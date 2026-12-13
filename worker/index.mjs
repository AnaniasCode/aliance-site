// Servidor do site no Cloudflare (Worker). Responde só os endereços /api/*;
// todo o resto (páginas, fotos, etc.) vem direto da pasta dist/.
//
//   GET  /api/pagamento → { ativo, teste }  (o site usa para saber se o pagamento online está ligado)
//   POST /api/pagamento → cria o pagamento no Mercado Pago (Checkout Pro) e devolve o link
//   GET  /api/pedidos   → lista os pagamentos do Mercado Pago com os dados de entrega
//                         (só para os donos: exige a senha PAINEL_SENHA no cabeçalho x-senha)
//   POST /api/minhas-compras → cliente consulta o próprio pedido (número + telefone/CPF/e-mail)
//   /api/notificacoes    → donos ativam/desativam/testam as notificações de venda no celular (senha)
//   POST /api/mp-webhook → o Mercado Pago avisa aqui quando um pagamento muda; se foi aprovado,
//                          os celulares dos donos recebem "Nova venda!" (veja notificacoes.mjs)
//   A cada 5 minutos (cron) o servidor também confere as vendas aprovadas, caso algum aviso falhe.
//
// Segredos (Cloudflare → Workers → aliance-site → Settings → Variables and Secrets):
//   MP_ACCESS_TOKEN  Access Token de produção do Mercado Pago da loja
//   PAINEL_SENHA     senha da página /pedidos
import { calcularPedido, novoId, brl } from "./pedido.mjs";
import { loja, chavesVapid, subscriptionValida, salvarAparelho, removerAparelho, listarAparelhos, enviarParaTodos } from "./notificacoes.mjs";
export { Notificacoes } from "./notificacoes.mjs";

const MP = "https://api.mercadopago.com";
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

// Forma escolhida no site → tipos de pagamento ESCONDIDOS no Mercado Pago
export const EXCLUIR = {
  "Pix": ["credit_card", "debit_card", "ticket", "prepaid_card"],
  "Cartão de débito": ["credit_card", "bank_transfer", "ticket"],
  "Cartão de crédito": ["debit_card", "bank_transfer", "ticket", "prepaid_card"],
};

const txt = (v, max = 120) => String(v ?? "").trim().slice(0, max);
const digits = (v) => String(v ?? "").replace(/\D/g, "");

// CPF com os dois dígitos verificadores certos
export function cpfValido(v) {
  const d = digits(v);
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  const dv = (n) => { let s = 0; for (let i = 0; i < n; i++) s += Number(d[i]) * (n + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
  return dv(9) === Number(d[9]) && dv(10) === Number(d[10]);
}
export const emailValido = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && e.length <= 120;
const cpfFmt = (d) => `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;

export function validarCliente(c = {}) {
  const cli = {
    nome: txt(c.nome, 80), telefone: digits(c.telefone).slice(0, 11), cep: digits(c.cep).slice(0, 8),
    rua: txt(c.rua), numero: txt(c.numero, 20), complemento: txt(c.complemento, 80),
    bairro: txt(c.bairro, 80), cidade: txt(c.cidade, 80), uf: txt(c.uf, 2).toUpperCase(), novidades: !!c.novidades,
    cpf: digits(c.cpf).slice(0, 11), email: txt(c.email, 120).toLowerCase(),
  };
  if (cli.nome.split(/\s+/).length < 2) return { erro: "Digite nome e sobrenome." };
  if (cli.telefone.length < 10) return { erro: "Telefone inválido." };
  if (!cpfValido(cli.cpf)) return { erro: "CPF inválido." };
  if (!emailValido(cli.email)) return { erro: "E-mail inválido." };
  if (cli.cep.length !== 8) return { erro: "CEP inválido." };
  for (const k of ["rua", "numero", "bairro", "cidade"]) if (!cli[k]) return { erro: "Endereço incompleto." };
  if (!/^[A-Z]{2}$/.test(cli.uf)) return { erro: "Estado inválido." };
  return { cli };
}

const fone = (t) => (t.length === 11 ? `(${t.slice(0, 2)}) ${t.slice(2, 7)}-${t.slice(7)}` : `(${t.slice(0, 2)}) ${t.slice(2, 6)}-${t.slice(6)}`);

export function montarPreferencia({ id, calc, cli, pagamento, origin }) {
  const [primeiro, ...resto] = cli.nome.split(/\s+/);
  const itensTxt = calc.linhas.map((l) => `${l.qty}x ${l.name} (${l.code}) Tam. ${l.size}`).join("; ");
  const endereco = `${cli.rua}, ${cli.numero}${cli.complemento ? " — " + cli.complemento : ""} | ${cli.bairro} — ${cli.cidade}/${cli.uf} | CEP ${cli.cep.slice(0, 5)}-${cli.cep.slice(5)}`;
  const retorno = `${origin}/pagamento-retorno`;
  return {
    items: [{ id, title: `Pedido ${id} — ALIANCE`, description: itensTxt.slice(0, 250), quantity: 1, unit_price: calc.total, currency_id: "BRL", category_id: "fashion" }],
    payer: {
      name: primeiro, surname: resto.join(" "), email: cli.email,
      identification: { type: "CPF", number: cli.cpf },
      phone: { area_code: cli.telefone.slice(0, 2), number: cli.telefone.slice(2) },
      address: { zip_code: cli.cep, street_name: cli.rua, street_number: cli.numero },
    },
    external_reference: id,
    back_urls: { success: retorno, pending: retorno, failure: retorno },
    notification_url: `${origin}/api/mp-webhook?source_news=webhooks`,
    auto_return: "approved",
    statement_descriptor: "ALIANCE",
    payment_methods: { excluded_payment_types: EXCLUIR[pagamento].map((t) => ({ id: t })), installments: 12 },
    metadata: {
      pedido: id, nome: cli.nome, telefone: fone(cli.telefone), cpf: cpfFmt(cli.cpf), email: cli.email, endereco, itens: itensTxt,
      cupom: calc.cupom, promocao: calc.promocao, subtotal: brl(calc.subtotal), desconto: brl(calc.desconto), frete: brl(calc.frete),
      total: brl(calc.total), forma_escolhida: pagamento, novidades: cli.novidades ? "Sim" : "Não",
    },
  };
}

// A chave é de conta de teste do Mercado Pago? (só para mostrar o aviso "modo de teste")
let _contaTeste = null;
async function contaDeTeste(token) {
  if (_contaTeste !== null) return _contaTeste;
  try {
    const r = await fetch(`${MP}/users/me`, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) return false;
    const u = await r.json();
    _contaTeste = Array.isArray(u.tags) && u.tags.includes("test_user");
    return _contaTeste;
  } catch { return false; }
}

async function criarPagamento(req, env) {
  const token = env.MP_ACCESS_TOKEN || "";
  if (!token) return json({ erro: "Pagamento online desligado." }, 503);
  let body;
  try { body = await req.json(); } catch { return json({ erro: "Pedido inválido." }, 400); }
  const { cli, erro } = validarCliente(body.cliente);
  if (erro) return json({ erro }, 400);
  if (!EXCLUIR[body.pagamento]) return json({ erro: "Forma de pagamento inválida." }, 400);
  let calc;
  try { calc = calcularPedido(body.itens, body.cupom, Date.now(), cli); } catch (e) { return json({ erro: e.message }, 400); }
  const id = novoId();
  const pref = montarPreferencia({ id, calc, cli, pagamento: body.pagamento, origin: new URL(req.url).origin });
  let res, j;
  try {
    res = await fetch(`${MP}/checkout/preferences`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Idempotency-Key": id },
      body: JSON.stringify(pref),
    });
    j = await res.json();
  } catch (e) {
    console.error("Mercado Pago indisponível:", e);
    return json({ erro: "Não foi possível falar com o Mercado Pago. Tente de novo em instantes." }, 502);
  }
  if (!res.ok) {
    console.error("Mercado Pago recusou a preferência:", res.status, JSON.stringify(j));
    return json({ erro: "Não foi possível iniciar o pagamento. Tente de novo." }, 502);
  }
  return json({ id, url: j.init_point, total: calc.total, subtotal: calc.subtotal, desconto: calc.desconto, frete: calc.frete, cupom: calc.cupom });
}

export const STATUS = {
  approved: "Pago", pending: "Aguardando pagamento", in_process: "Em análise", authorized: "Autorizado",
  rejected: "Recusado", cancelled: "Cancelado", refunded: "Estornado", charged_back: "Contestado",
};
const FORMA = { bank_transfer: "Pix", credit_card: "Cartão de crédito", debit_card: "Cartão de débito", account_money: "Saldo Mercado Pago", prepaid_card: "Cartão pré-pago", ticket: "Boleto" };

export function resumoPagamento(p) {
  const md = p.metadata || {};
  const parc = p.payment_type_id === "credit_card" && p.installments > 1 ? ` em ${p.installments}x` : "";
  return {
    id: String(p.id), data: p.date_created, situacao: STATUS[p.status] || p.status, status: p.status,
    pedido: p.external_reference || md.pedido || "", valor: brl(Number(p.transaction_amount || 0)),
    forma: (FORMA[p.payment_type_id] || p.payment_type_id || "") + parc,
    nome: md.nome || [p.payer?.first_name, p.payer?.last_name].filter(Boolean).join(" "),
    telefone: md.telefone || "", cpf: md.cpf || "", email: md.email || "", endereco: md.endereco || "", itens: md.itens || p.description || "",
    cupom: md.cupom || "", promocao: md.promocao || "", desconto: md.desconto || "", frete: md.frete || "", novidades: md.novidades || "",
  };
}

function senhaCerta(dada, certa) {
  if (!certa || typeof dada !== "string" || dada.length !== certa.length) return false;
  let d = 0;
  for (let i = 0; i < certa.length; i++) d |= dada.charCodeAt(i) ^ certa.charCodeAt(i);
  return d === 0;
}

async function listarPedidos(req, env) {
  if (!env.PAINEL_SENHA) return json({ erro: "Página de pedidos desligada (falta a senha PAINEL_SENHA)." }, 503);
  if (!senhaCerta(req.headers.get("x-senha"), env.PAINEL_SENHA)) return json({ erro: "Senha incorreta." }, 401);
  if (!env.MP_ACCESS_TOKEN) return json({ erro: "Pagamento online desligado." }, 503);
  // A busca do Mercado Pago traz TODOS os pagamentos da conta (vendas presenciais, Pix recebidos…).
  // Ficam só os pedidos criados pelo site: número AL<data>-XXXX ou dados do pedido (metadata).
  const doSite = (p) => /^AL\d{6}-[A-Z0-9]{4}$/.test(p.external_reference || "") || !!(p.metadata && p.metadata.pedido);
  const pedidos = [];
  for (let offset = 0; offset < 1000; offset += 100) {
    const r = await fetch(`${MP}/v1/payments/search?sort=date_created&criteria=desc&limit=100&offset=${offset}&range=date_created&begin_date=NOW-90DAYS&end_date=NOW`, {
      headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` },
    });
    if (!r.ok) { console.error("Busca de pagamentos falhou:", r.status); return json({ erro: "Não foi possível consultar o Mercado Pago." }, 502); }
    const j = await r.json();
    const lote = j.results || [];
    pedidos.push(...lote.filter(doSite).map(resumoPagamento));
    if (lote.length < 100) break;
  }
  return json({ pedidos });
}

// Cliente consulta o próprio pedido: precisa do número do pedido E do telefone usado na compra.
// Devolve só o necessário para acompanhar a compra (sem endereço completo).
async function minhaCompra(req, env) {
  if (!env.MP_ACCESS_TOKEN) return json({ erro: "Consulta indisponível no momento." }, 503);
  let body;
  try { body = await req.json(); } catch { return json({ erro: "Dados inválidos." }, 400); }
  const pedido = String(body.pedido || "").trim().toUpperCase();
  const contato = String(body.contato || body.telefone || "").trim();
  const email = contato.includes("@") ? contato.toLowerCase() : "";
  const tel = email ? "" : contato.replace(/\D/g, "").replace(/^55(?=\d{10,11}$)/, "");
  if (!/^AL\d{6}-[A-Z0-9]{4}$/.test(pedido)) return json({ erro: "Número do pedido inválido. Ele começa com AL, por exemplo AL261127-AB12." }, 400);
  if (!email && tel.length < 10) return json({ erro: "Digite o telefone com DDD, o CPF ou o e-mail usado na compra." }, 400);
  const r = await fetch(`${MP}/v1/payments/search?external_reference=${encodeURIComponent(pedido)}&sort=date_created&criteria=desc&limit=20`, {
    headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` },
  });
  if (!r.ok) return json({ erro: "Não foi possível consultar agora. Tente de novo." }, 502);
  const j = await r.json();
  const so = (v) => String(v || "").replace(/\D/g, "");
  const confere = (md = {}) => email
    ? String(md.email || "").toLowerCase() === email
    : (so(md.telefone) && so(md.telefone) === tel) || (so(md.cpf) && so(md.cpf) === tel);
  const pags = (j.results || []).filter((p) => p.external_reference === pedido && confere(p.metadata));
  // mesma resposta para "não existe" e "telefone errado", para não revelar pedidos de outras pessoas
  if (!pags.length) return json({ erro: "Não encontramos um pedido pago pelo site com esse número e esses dados. Pedidos enviados pelo WhatsApp não aparecem aqui: fale com a loja." }, 404);
  const p = pags.find((x) => x.status === "approved") || pags[0];
  const r0 = resumoPagamento(p);
  return json({ pedido: r0.pedido, data: r0.data, situacao: r0.situacao, status: r0.status, valor: r0.valor, forma: r0.forma,
    itens: r0.itens, cupom: r0.cupom, promocao: r0.promocao, desconto: r0.desconto, frete: r0.frete,
    cidade: (r0.endereco.split(" | ")[1] || "").trim() });
}

/* ---------- Notificações de venda no celular dos donos ---------- */
const CONTATO_PUSH = "mailto:lojaaliancebrl@gmail.com"; // e-mail público da loja (exigido pelos serviços de push)
const PEDIDO_RE = /^AL\d{6}-[A-Z0-9]{4}$/;

export async function avisarVenda(env, p) {
  const pedido = p.external_reference || (p.metadata && p.metadata.pedido) || "";
  if (p.status !== "approved" || !PEDIDO_RE.test(pedido)) return "ignorado";
  const db = loja(env);
  const inicio = await db.get("inicio");
  if (!inicio) return "ninguém ativou";
  if (Date.parse(p.date_approved || p.date_created) < inicio - 60000) return "venda antiga";
  if (!(await db.putIfAbsent("avisado:" + pedido, Date.now())).criado) return "já avisado";
  const r = resumoPagamento(p);
  const pecas = String(r.itens || "").split("; ").filter(Boolean);
  const qtd = pecas.reduce((n, t) => n + (parseInt(t, 10) || 1), 0);
  const res = await enviarParaTodos(db, {
    title: `Nova venda! ${r.valor}`,
    body: `${r.nome || "Cliente"} · ${pecas.length === 1 ? pecas[0].replace(/ \(AL-\d+\)/, "") : `${qtd} camisetas`} · ${r.forma}\nPedido ${pedido}${r.endereco ? " · " + (r.endereco.split(" | ")[1] || "").replace(/^.* — /, "") : ""}`,
    url: "/pedidos", tag: pedido,
  }, CONTATO_PUSH);
  return `avisado (${res.enviados}/${res.total})`;
}

async function webhookMP(req, env, ctx) {
  const url = new URL(req.url);
  let body = {};
  try { body = await req.json(); } catch {}
  const tipo = body.type || body.topic || url.searchParams.get("type") || url.searchParams.get("topic");
  const id = String((body.data && body.data.id) || url.searchParams.get("data.id") || url.searchParams.get("id") || "");
  if (tipo === "payment" && /^\d{1,20}$/.test(id) && env.MP_ACCESS_TOKEN && env.NOTIF) {
    // confere direto no Mercado Pago (não confia no conteúdo do aviso)
    ctx.waitUntil((async () => {
      const r = await fetch(`${MP}/v1/payments/${id}`, { headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` } });
      if (r.ok) console.log("webhook", id, await avisarVenda(env, await r.json()));
    })().catch((e) => console.error("webhook falhou:", e)));
  }
  return new Response("ok");
}

// Rede de segurança: a cada 5 minutos confere as últimas vendas aprovadas
export async function conferirVendas(env) {
  if (!env.MP_ACCESS_TOKEN || !env.NOTIF) return;
  const db = loja(env);
  if (!(await db.get("inicio"))) return;
  const r = await fetch(`${MP}/v1/payments/search?sort=date_created&criteria=desc&limit=50&range=date_created&begin_date=NOW-3DAYS&end_date=NOW`, {
    headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` },
  });
  if (!r.ok) { console.error("cron: busca falhou", r.status); return; }
  for (const p of (await r.json()).results || []) if (p.status === "approved") await avisarVenda(env, p);
  // limpa registros de aviso com mais de 30 dias
  const velhos = Object.entries(await db.list("avisado:")).filter(([, t]) => Date.now() - t > 30 * 86400000);
  for (const [k] of velhos) await db.delete(k);
}

async function notificacoes(req, env, url) {
  if (!env.PAINEL_SENHA) return json({ erro: "Página de pedidos desligada (falta a senha PAINEL_SENHA)." }, 503);
  if (!senhaCerta(req.headers.get("x-senha"), env.PAINEL_SENHA)) return json({ erro: "Senha incorreta." }, 401);
  if (!env.NOTIF) return json({ erro: "Notificações indisponíveis neste servidor." }, 503);
  const db = loja(env);
  if (req.method === "GET") return json({ chave: (await chavesVapid(db)).pub, aparelhos: await listarAparelhos(db) });
  let body = {};
  try { body = await req.json(); } catch {}
  const s = body.subscription || {};
  if (url.pathname === "/api/notificacoes/teste" && req.method === "POST") {
    const res = await enviarParaTodos(db, { title: "Teste de notificação 🔔", body: "Está funcionando! Quando entrar uma venda paga, o aviso chega assim.", url: "/pedidos", tag: "teste" }, CONTATO_PUSH, s.endpoint || null);
    return json(res);
  }
  if (req.method === "POST") {
    if (!subscriptionValida(s)) return json({ erro: "Este navegador mandou dados inválidos. Tente de novo." }, 400);
    let novo;
    try { ({ novo } = await salvarAparelho(db, s, body.nome)); } catch (e) { return json({ erro: e.message }, 400); }
    // só manda o "ligado" na primeira vez (a página reconfirma o aparelho sempre que abre)
    if (!novo) return json({ ok: true, novo, aparelhos: await listarAparelhos(db) });
    const res = await enviarParaTodos(db, { title: "Notificações ligadas ✅", body: "Este aparelho vai avisar quando entrar uma venda nova no site.", url: "/pedidos", tag: "ligado" }, CONTATO_PUSH, s.endpoint);
    return json({ ok: true, novo, ...res, aparelhos: await listarAparelhos(db) });
  }
  if (req.method === "DELETE") {
    if (s.endpoint) await removerAparelho(db, s.endpoint);
    return json({ ok: true, aparelhos: await listarAparelhos(db) });
  }
  return json({ erro: "Método não permitido." }, 405);
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(conferirVendas(env).catch((e) => console.error("cron falhou:", e)));
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/api/mp-webhook") return webhookMP(req, env, ctx);
    if (url.pathname === "/api/notificacoes" || url.pathname === "/api/notificacoes/teste") return notificacoes(req, env, url);
    if (url.pathname === "/api/pagamento") {
      if (req.method === "GET") {
        const token = env.MP_ACCESS_TOKEN || "";
        return json({ ativo: !!token, teste: token ? await contaDeTeste(token) : false });
      }
      if (req.method === "POST") return criarPagamento(req, env);
      return json({ erro: "Método não permitido." }, 405);
    }
    if (url.pathname === "/api/pedidos" && req.method === "GET") return listarPedidos(req, env);
    if (url.pathname === "/api/minhas-compras" && req.method === "POST") return minhaCompra(req, env);
    if (url.pathname.startsWith("/api/")) return json({ erro: "Não encontrado." }, 404);
    return env.ASSETS.fetch(req);
  },
};
