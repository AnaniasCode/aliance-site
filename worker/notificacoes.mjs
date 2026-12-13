// Notificações no celular dos donos (Web Push), sem app e sem serviço pago.
//
// Como funciona:
//  - Na página /pedidos, o dono toca em "Ativar notificações". O navegador do celular gera um
//    endereço de entrega (subscription) que fica guardado aqui, no armazenamento do Cloudflare.
//  - Quando o Mercado Pago avisa que um pagamento foi aprovado, o servidor manda a notificação
//    para todos os aparelhos ativados. A mensagem vai criptografada (só o celular consegue ler).
//
// Armazenamento: um Durable Object ("Notificacoes"), criado sozinho pelo Cloudflare na publicação
// (veja wrangler.jsonc). Guarda: os aparelhos ("sub:..."), as chaves VAPID (geradas sozinhas no
// primeiro uso) e os pedidos já avisados ("avisado:AL...") para não avisar duas vezes.

const te = new TextEncoder();
export const b64u = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
  dec: (s) => Uint8Array.from(atob(String(s).replace(/-/g, "+").replace(/_/g, "/") + "===".slice((String(s).length + 3) % 4)), (c) => c.charCodeAt(0)),
};
const concat = (...partes) => {
  const out = new Uint8Array(partes.reduce((n, p) => n + p.length, 0));
  let i = 0; for (const p of partes) { out.set(p, i); i += p.length; }
  return out;
};

/* ---------- Armazenamento ---------- */
export class Notificacoes {
  constructor(state) { this.storage = state.storage; }
  async fetch(req) {
    const { op, key, value, prefix } = await req.json();
    const s = this.storage;
    let r = null;
    if (op === "get") r = (await s.get(key)) ?? null;
    else if (op === "put") { await s.put(key, value); r = true; }
    else if (op === "delete") r = await s.delete(key);
    else if (op === "list") r = Object.fromEntries(await s.list({ prefix }));
    else if (op === "putIfAbsent") {
      // sem "await" de rede no meio: o Durable Object garante que duas chamadas não se misturam
      const atual = await s.get(key);
      if (atual === undefined) { await s.put(key, value); r = { criado: true, value }; } else r = { criado: false, value: atual };
    }
    return Response.json(r);
  }
}

export function loja(env) {
  const stub = env.NOTIF.get(env.NOTIF.idFromName("loja"));
  const call = async (b) => (await stub.fetch("https://notificacoes/", { method: "POST", body: JSON.stringify(b) })).json();
  return {
    get: (key) => call({ op: "get", key }),
    put: (key, value) => call({ op: "put", key, value }),
    delete: (key) => call({ op: "delete", key }),
    list: (prefix) => call({ op: "list", prefix }),
    putIfAbsent: (key, value) => call({ op: "putIfAbsent", key, value }),
  };
}

/* ---------- Chaves VAPID (identificam a loja para os serviços de push) ---------- */
export async function chavesVapid(db) {
  const v = await db.get("vapid");
  if (v) return v;
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const novo = {
    priv: await crypto.subtle.exportKey("jwk", kp.privateKey),
    pub: b64u.enc(await crypto.subtle.exportKey("raw", kp.publicKey)),
  };
  return (await db.putIfAbsent("vapid", novo)).value;
}

export async function jwtVapid(v, endpoint, contato) {
  const head = b64u.enc(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64u.enc(te.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contato })));
  const { key_ops, ext, ...jwk } = v.priv;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, te.encode(`${head}.${body}`));
  return `${head}.${body}.${b64u.enc(sig)}`;
}

/* ---------- Criptografia da mensagem (RFC 8291, aes128gcm) ---------- */
async function hkdf(salt, ikm, info, bytes) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, bytes * 8));
}

export async function cifrar(sub, texto) {
  const uaPub = b64u.dec(sub.keys.p256dh), auth = b64u.dec(sub.keys.auth);
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(auth, shared, concat(te.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const k = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, k, concat(te.encode(texto), new Uint8Array([2]))));
  const cab = new Uint8Array(21);
  cab.set(salt); new DataView(cab.buffer).setUint32(16, 4096); cab[20] = asPub.length;
  return concat(cab, asPub, ct);
}

/* ---------- Aparelhos ---------- */
const chaveSub = async (endpoint) => "sub:" + b64u.enc(await crypto.subtle.digest("SHA-256", te.encode(endpoint))).slice(0, 22);

export function subscriptionValida(s) {
  try {
    const u = new URL(s.endpoint);
    return u.protocol === "https:" && s.endpoint.length < 1000 && b64u.dec(s.keys.p256dh).length === 65 && b64u.dec(s.keys.auth).length === 16;
  } catch { return false; }
}

export async function salvarAparelho(db, s, nome) {
  const subs = await db.list("sub:");
  const k = await chaveSub(s.endpoint);
  if (!subs[k] && Object.keys(subs).length >= 20) throw new Error("Limite de 20 aparelhos. Desligue algum antes.");
  await db.put(k, { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, nome: String(nome || "Aparelho").slice(0, 40), criado: (subs[k] && subs[k].criado) || Date.now() });
  await db.putIfAbsent("inicio", Date.now()); // vendas aprovadas antes disso não geram aviso
  return { novo: !subs[k] };
}
export const removerAparelho = async (db, endpoint) => db.delete(await chaveSub(endpoint));
export async function listarAparelhos(db) {
  return Object.values(await db.list("sub:")).map((s) => ({ nome: s.nome, criado: s.criado }));
}

/* ---------- Envio ---------- */
// msg = { title, body, url, tag }. Devolve quantos aparelhos receberam.
export async function enviarParaTodos(db, msg, contato, so = null) {
  const v = await chavesVapid(db);
  const subs = Object.entries(await db.list("sub:")).filter(([, s]) => !so || s.endpoint === so);
  const res = await Promise.all(subs.map(async ([k, s]) => {
    try {
      const r = await fetch(s.endpoint, {
        method: "POST",
        headers: {
          Authorization: `vapid t=${await jwtVapid(v, s.endpoint, contato)}, k=${v.pub}`,
          "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "86400", Urgency: "high",
        },
        body: await cifrar(s, JSON.stringify(msg)),
      });
      if (r.status === 404 || r.status === 410) { await db.delete(k); return "removido"; } // aparelho desativou
      if (!r.ok) { console.error("Push recusado:", r.status, (await r.text()).slice(0, 300)); return "erro"; }
      return "ok";
    } catch (e) { console.error("Push falhou:", e); return "erro"; }
  }));
  return { enviados: res.filter((x) => x === "ok").length, total: subs.length, removidos: res.filter((x) => x === "removido").length };
}
