/**
 * The worker answers on two hosts: the original workers.dev address and the
 * imagebank.nimlasmedia.com Custom Domain. Both must serve every route, links the
 * worker makes must use the host the request came in on, and an OAuth token
 * issued on either host must work on the other.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "./db";
import { makeDb, makeEnv, makeR2, TINY_PNG } from "../test/helpers";
import type { Env } from "./types";

let db: Db;
vi.mock("./db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./db")>()),
  createDb: () => db,
}));
const { default: worker } = await import("./index");

const OLD = "https://bildebank.filipkronstad.workers.dev";
const NEW = "https://imagebank.nimlasmedia.com";
const HOSTS = [OLD, NEW] as const;
const LOCAL = "http://localhost:8787";
const OTHER = { [OLD]: NEW, [NEW]: OLD } as Record<string, string>;
// As in wrangler.toml.
const OAUTH_ORIGINS = `${OLD},${NEW}`;

const ctxStub = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext;
const REDIRECT = "http://localhost:4567/callback";
const VERIFIER = "test-verifier-0123456789-abcdefghijklmnopqrstuvwxyz";

let env: Env;
let r2: ReturnType<typeof makeR2>;
beforeEach(async () => {
  db = await makeDb();
  r2 = makeR2();
  env = makeEnv({ R2_BUCKET: r2.bucket, OAUTH_ORIGINS });
  vi.spyOn(console, "log").mockImplementation(() => {});
});

const send = (req: Request) => worker.fetch(req, env, ctxStub);

// ── OAuth helpers (host-aware versions of the ones in tokens.test.ts) ───────

async function createToken(
  name: string,
  access: "read" | "write" = "write",
): Promise<string> {
  const res = await send(
    new Request(`${OLD}/admin/mcp-tokens`, {
      method: "POST",
      headers: {
        Authorization: "Bearer admin-key",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name, access }),
    }),
  );
  expect(res.status).toBe(201);
  return ((await res.json()) as { token: string }).token;
}

async function challenge(): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER)),
  );
  return btoa(String.fromCharCode(...digest))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

const cookiesOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

/** Register, sign in and exchange the code, all on `host`. Returns both tokens. */
async function signIn(host: string, pat: string) {
  const reg = await send(
    new Request(`${host}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["http://localhost/callback"],
        token_endpoint_auth_method: "none",
        client_name: "Claude Code",
      }),
    }),
  );
  expect(reg.status).toBe(201);
  const clientId = ((await reg.json()) as { client_id: string }).client_id;

  const url = `${host}/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: "bildebank",
    state: "s",
    code_challenge: await challenge(),
    code_challenge_method: "S256",
  })}`;
  const pageRes = await send(new Request(url));
  expect(pageRes.status).toBe(200);
  const cookie = cookiesOf(pageRes);
  const handle = /name="handle" value="([^"]+)"/.exec(
    await pageRes.text(),
  )![1]!;

  const approved = await send(
    new Request(url, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ handle, key: pat }),
    }),
  );
  expect(approved.status).toBe(302);
  const location = new URL(approved.headers.get("Location")!);
  // RFC 9207: the authorization response names the host the client signed in on.
  expect(location.searchParams.get("iss")).toBe(host);
  const code = location.searchParams.get("code")!;

  const res = await send(
    new Request(`${host}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: VERIFIER,
      }),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    access_token: string;
    refresh_token: string;
  };
  return {
    clientId,
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
  };
}

async function refresh(host: string, clientId: string, refreshToken: string) {
  return send(
    new Request(`${host}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      }),
    }),
  );
}

function rpc(host: string, accessToken: string, body: unknown) {
  return send(
    new Request(`${host}/mcp`, {
      method: "POST",
      headers: {
        // workerd always sends Host; the MCP handler checks it on *.workers.dev.
        Host: new URL(host).host,
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify(body),
    }),
  );
}

async function parse<T>(res: Response): Promise<T> {
  const text = await res.text();
  const json = text.startsWith("{") ? text : /^data: (.*)$/m.exec(text)![1]!;
  return JSON.parse(json) as T;
}

const initialize = (host: string, accessToken: string) =>
  rpc(host, accessToken, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    },
  });

async function callTool<T>(
  host: string,
  accessToken: string,
  name: string,
  args: unknown = {},
): Promise<T> {
  const res = await rpc(host, accessToken, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(res.status).toBe(200);
  const body = await parse<{
    result: { isError?: boolean; structuredContent: T };
  }>(res);
  expect(body.result.isError).toBeFalsy();
  return body.result.structuredContent;
}

function apiUpload(host: string, filename = "logo.png") {
  const form = new FormData();
  form.append("file", new File([TINY_PNG], filename, { type: "image/png" }));
  return send(
    new Request(`${host}/api/images/upload`, {
      method: "POST",
      headers: { Authorization: "Bearer correct-key" },
      body: form,
    }),
  );
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe.each(HOSTS)("on %s", (host) => {
  it("/health answers", async () => {
    const res = await send(new Request(`${host}/health`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", env: "test" });
  });

  it("/api uses the same API_SECRET and returns links on this host", async () => {
    expect((await send(new Request(`${host}/api/images`))).status).toBe(401);

    const up = await apiUpload(host);
    expect(up.status).toBe(201);
    const { url } = (await up.json()) as { url: string };
    expect(url.startsWith(`${host}/files/`)).toBe(true);

    const list = await send(
      new Request(`${host}/api/images`, {
        headers: { Authorization: "Bearer correct-key" },
      }),
    );
    expect(list.status).toBe(200);
    const { data } = (await list.json()) as { data: { url: string }[] };
    expect(data).toHaveLength(1);
    expect(data[0]!.url).toBe(url);
  });

  it("/files serves a stored file, whichever host it was uploaded through", async () => {
    const up = await apiUpload(OTHER[host]!);
    const key = new URL(
      ((await up.json()) as { url: string }).url,
    ).pathname.replace("/files/", "");
    const res = await send(new Request(`${host}/files/${key}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(TINY_PNG);
    expect((await send(new Request(`${host}/files/nope.png`))).status).toBe(
      404,
    );
  });

  it("publishes OAuth and MCP metadata for this host", async () => {
    const prm = await send(
      new Request(`${host}/.well-known/oauth-protected-resource/mcp`),
    );
    expect(prm.status).toBe(200);
    expect(await prm.json()).toMatchObject({
      resource: `${host}/mcp`,
      authorization_servers: [host],
    });

    const as = await send(
      new Request(`${host}/.well-known/oauth-authorization-server`),
    );
    expect(as.status).toBe(200);
    expect(await as.json()).toMatchObject({
      issuer: host,
      authorization_endpoint: `${host}/authorize`,
      token_endpoint: `${host}/oauth/token`,
      registration_endpoint: `${host}/oauth/register`,
    });

    const challenge = await send(
      new Request(`${host}/mcp`, { method: "POST" }),
    );
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="${host}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("/mcp works with a sign-in made here, and with one made on the other host", async () => {
    const pat = await createToken("Kari");
    const here = await signIn(host, pat);
    const there = await signIn(OTHER[host]!, pat);
    expect((await initialize(host, here.accessToken)).status).toBe(200);
    expect((await initialize(host, there.accessToken)).status).toBe(200);
  });

  it("MCP tools return image links on this host", async () => {
    await apiUpload(OTHER[host]!);
    const { accessToken } = await signIn(
      OTHER[host]!,
      await createToken("Kari"),
    );
    const found = await callTool<{ images: { url: string }[] }>(
      host,
      accessToken,
      "search_images",
    );
    expect(found.images).toHaveLength(1);
    expect(found.images[0]!.url.startsWith(`${host}/files/`)).toBe(true);
  });

  it("/upload: create_upload_link gives a link on this host, and it works", async () => {
    const { accessToken } = await signIn(host, await createToken("Kari"));
    const link = await callTool<{ url: string; uploadEndpoint: string }>(
      host,
      accessToken,
      "create_upload_link",
    );
    expect(link.url.startsWith(`${host}/upload/bb_up_`)).toBe(true);
    expect(link.uploadEndpoint).toBe(link.url);

    const page = await send(new Request(link.url));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Upload images to Bildebank");

    const form = new FormData();
    form.append(
      "file",
      new File([TINY_PNG], "via-link.png", { type: "image/png" }),
    );
    const posted = await send(
      new Request(link.url, { method: "POST", body: form }),
    );
    expect(posted.status).toBe(201);
    const { image } = (await posted.json()) as { image: { url: string } };
    expect(image.url.startsWith(`${host}/files/`)).toBe(true);
  });

  it("/upload: a link made on the other host also opens here", async () => {
    const { accessToken } = await signIn(
      OTHER[host]!,
      await createToken("Kari"),
    );
    const link = await callTool<{ url: string }>(
      OTHER[host]!,
      accessToken,
      "create_upload_link",
    );
    const page = await send(
      new Request(`${host}${new URL(link.url).pathname}`),
    );
    expect(page.status).toBe(200);
  });
});

describe("OAuth across hosts", () => {
  it("a refresh token from one host can be redeemed on the other, and the new token works on both", async () => {
    const pat = await createToken("Kari");
    for (const [from, to] of [
      [OLD, NEW],
      [NEW, OLD],
    ] as const) {
      const { clientId, refreshToken } = await signIn(from, pat);
      const res = await refresh(to, clientId, refreshToken);
      expect(res.status).toBe(200);
      const { access_token } = (await res.json()) as { access_token: string };
      expect((await initialize(OLD, access_token)).status).toBe(200);
      expect((await initialize(NEW, access_token)).status).toBe(200);
    }
  });

  it("revoking a personal token cuts access on both hosts", async () => {
    const pat = await createToken("Kari");
    const old = await signIn(OLD, pat);
    const neu = await signIn(NEW, pat);
    const del = await send(
      new Request(`${NEW}/admin/mcp-tokens/Kari`, {
        method: "DELETE",
        headers: { Authorization: "Bearer admin-key" },
      }),
    );
    expect(await del.json()).toEqual({ name: "Kari", revokedGrants: 2 });
    for (const host of HOSTS) {
      expect((await initialize(host, old.accessToken)).status).toBe(401);
      expect((await initialize(host, neu.accessToken)).status).toBe(401);
    }
  });

  it("a host not in OAUTH_ORIGINS (wrangler dev, previews) neither accepts nor gives shared tokens", async () => {
    const pat = await createToken("Kari");
    const listed = await signIn(OLD, pat);
    const local = await signIn(LOCAL, pat);
    expect((await initialize(LOCAL, listed.accessToken)).status).toBe(401);
    expect((await initialize(LOCAL, local.accessToken)).status).toBe(200);
    expect((await initialize(OLD, local.accessToken)).status).toBe(401);
  });

  it("without OAUTH_ORIGINS each host keeps only its own tokens (the old behaviour)", async () => {
    env = makeEnv({ R2_BUCKET: r2.bucket });
    const { accessToken } = await signIn(OLD, await createToken("Kari"));
    expect((await initialize(OLD, accessToken)).status).toBe(200);
    expect((await initialize(NEW, accessToken)).status).toBe(401);
  });
});
