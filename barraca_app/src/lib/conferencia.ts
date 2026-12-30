// Conferência das contagens antes de fechar o turno (versão 68):
// 1) venda fora do normal: compara o vendido de cada produto com o normal daquele período (manhã/tarde/noite)
//    nas últimas 4 semanas;
//    → o app pede para RECONTAR esses produtos antes de fechar (sem valores em R$);
// B) chegada fora do normal: pede para confirmar a quantidade digitando de novo.
//    Copos ficam de fora: chegam em pacotes grandes (300ml: 100; 400ml e 500ml: 50) e, como às vezes vêm com
//    defeito, são contados um por um. Versão 70: chegada de copos MENOR QUE 40 pede confirmação (um dígito
//    a menos muda muito o fechamento, ex.: 10 em vez de 100).

const SEM_CONFERIR_CHEGADA = new Set(["cc_300", "cc_400", "cc_500"]);
export const MIN_CHEGADA_COPOS = 40;
import { vendeu, getAllProducts, type State, type Turno } from "@/lib/store";
import { somarDias } from "@/lib/folha";

const JANELA_DIAS = 28;
const MIN_AMOSTRAS = 3;

function amostras(state: State, t: Turno, pid: string, campo: "vendido" | "chegada"): number[] {
  const de = somarDias(t.date, -JANELA_DIAS);
  const out: number[] = [];
  for (const h of state.historico) {
    if (h.id === t.id || !h.closedAt || h.shift !== t.shift || h.date < de || h.date >= t.date) continue;
    const it = h.items[pid];
    if (!it) continue;
    out.push(campo === "vendido" ? (vendeu(it) ?? 0) : (it.chegada ?? 0));
  }
  return out;
}

function percentil(v: number[], q: number) {
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))];
}

export interface ForaDoNormal { pid: string; nome: string; vendido: number; normalDe: number; normalAte: number }

// Produtos que venderam muito acima do normal deste período (sinal de sobra contada a menos ou chegada errada)
export function vendasForaDoNormal(state: State, t: Turno): ForaDoNormal[] {
  const out: ForaDoNormal[] = [];
  for (const p of getAllProducts(state)) {
    const it = t.items[p.id];
    if (!it || it.sobra == null || !p.saleable) continue;
    const vendido = vendeu(it) ?? 0;
    const am = amostras(state, t, p.id, "vendido");
    if (am.length < MIN_AMOSTRAS) continue;
    const p80 = percentil(am, 0.8);
    if (vendido > Math.max(p80 * 1.6, p80 + 3)) {
      out.push({ pid: p.id, nome: p.name, vendido, normalDe: percentil(am, 0.2), normalAte: p80 });
    }
  }
  return out.sort((a, b) => (b.vendido - b.normalAte) - (a.vendido - a.normalAte));
}

// Chegada fora do normal neste período: produto que nunca recebe nesse período, ou quantidade bem acima
export function chegadaForaDoNormal(state: State, t: Turno, pid: string, n: number): { nunca: boolean; normalAte: number; poucosCopos?: boolean } | null {
  if (!(n > 0)) return null;
  // copos: só confere chegada menor que 40 (acima disso, qualquer quantidade é normal)
  if (SEM_CONFERIR_CHEGADA.has(pid)) return n < MIN_CHEGADA_COPOS ? { nunca: false, normalAte: 0, poucosCopos: true } : null;
  const am = amostras(state, t, pid, "chegada");
  if (am.length < MIN_AMOSTRAS) return null;
  const comChegada = am.filter((x) => x > 0);
  if (comChegada.length === 0) return { nunca: true, normalAte: 0 };
  const p80 = percentil(comChegada, 0.8);
  return n > Math.max(p80 * 1.6, p80 + 6) ? { nunca: false, normalAte: p80 } : null;
}

// ───── Versão 72: caixa que não bate → recontar 4 produtos (às cegas) ─────
// Limite: R$ 30 de diferença (falta ou sobra), pedido do dono.
export const LIMITE_RECONTAGEM_CAIXA = 30;
export const limiteRecontagemCaixa = (_esperado: number) => LIMITE_RECONTAGEM_CAIXA;

// 2 suspeitos + 2 aleatórios, mostrados na ordem da lista de produtos (ninguém sabe quais são os suspeitos).
// Sobrou dinheiro → a sobra deve ter sido contada a MAIS: suspeitos são os que venderam MENOS que o normal.
// Faltou dinheiro → suspeitos são os que venderam MAIS que o normal. Pesa o preço (erro em produto caro pesa mais).
export function produtosParaRecontar(state: State, t: Turno, diferenca: number, sorteio: () => number = Math.random): string[] {
  const produtos = getAllProducts(state);
  const cands = produtos.filter((p) => p.saleable && p.price > 0 && t.items[p.id] && t.items[p.id].sobra != null);
  const sobrou = diferenca > 0;
  const pontuar = (p: (typeof cands)[number]) => {
    const it = t.items[p.id];
    const vendido = vendeu(it) ?? 0;
    const am = amostras(state, t, p.id, "vendido");
    if (am.length >= MIN_AMOSTRAS) {
      const normal = percentil(am, 0.5);
      return (sobrou ? normal - vendido : vendido - normal) * p.price;
    }
    // sem histórico: produtos de maior valor em estoque (sobrou) ou de maior venda (faltou), com peso pequeno
    return ((sobrou ? (it.sobra ?? 0) : vendido) * p.price) / 100;
  };
  const ordenados = cands.map((p) => ({ id: p.id, s: pontuar(p) })).sort((a, b) => b.s - a.s);
  const suspeitos = ordenados.filter((x) => x.s > 0).slice(0, 2).map((x) => x.id);
  for (const x of ordenados) { if (suspeitos.length >= 2) break; if (!suspeitos.includes(x.id)) suspeitos.push(x.id); }
  const resto = cands.map((p) => p.id).filter((id) => !suspeitos.includes(id));
  const aleatorios: string[] = [];
  while (aleatorios.length < 2 && resto.length > 0) aleatorios.push(resto.splice(Math.floor(sorteio() * resto.length), 1)[0]);
  const escolhidos = new Set([...suspeitos, ...aleatorios]);
  return produtos.filter((p) => escolhidos.has(p.id)).map((p) => p.id);
}

// Anotação da recontagem no próprio fechamento (sem coluna nova no banco): chave "recontado:<produto>:<antes>><depois>"
export const PREFIXO_RECONTADO = "recontado:";
export const chaveRecontado = (pid: string, antes: number | null, depois: number) => `${PREFIXO_RECONTADO}${pid}:${antes ?? ""}>${depois}`;
export function recontagensDoTurno(t: Turno): { pid: string; antes: number | null; depois: number }[] {
  return Object.keys(t.caixa.camposPreenchidos ?? {})
    .filter((k) => k.startsWith(PREFIXO_RECONTADO))
    .map((k) => {
      const [pid, valores] = k.slice(PREFIXO_RECONTADO.length).split(":");
      const [a, d] = (valores ?? "").split(">");
      return { pid, antes: a === "" ? null : Number(a), depois: Number(d) };
    });
}
