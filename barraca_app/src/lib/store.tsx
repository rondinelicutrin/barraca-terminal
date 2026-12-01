import { createContext, useContext, useEffect, useReducer, useRef, type ReactNode } from "react";
import { DEFAULT_PRODUCTS, type Product } from "./products";
import { todayISO } from "./format";
import { supabase } from "./supabase";
import { enviar, processar, registrarExecutor, pendentesDoTipo, descartarPendentes } from "./fila";

export type ShiftKey = "manha" | "tarde" | "noite";

export interface ShiftItem {
  entrada: number;
  chegada: number | null; // null = not filled yet (obrigatório preencher antes de fechar o turno)
  sobra: number | null; // null = not filled
  consumo: number;
  consumoEst?: number; // gelo only
  descarte: number;
}

export interface MaquininhaState {
  base: number;
  display: number; // shown/typed
  // noite only:
  ate00?: number;
  apos00?: number;
}

export interface Caixa {
  // Dinheiro final = todo o dinheiro contado no caixa ao fim do turno
  dinheiroFinal: number;
  // Malote = parte do dinheiro final enviada ao dono (subtração)
  dinheiroMalote: number;
  // Moedas inicial (referência do turno anterior) e final
  moedasInicial: number;  // herdado do turno anterior (readonly)
  moedasFinal: number;    // contado ao fim
  pix: number;
  voucher: number;
  maq1: MaquininhaState;
  maq2Ativa: boolean;
  maq2: MaquininhaState;
  caixaFimPrev: number; // referência: dinheiroFinal do turno anterior
  // preenchimento obrigatório rastreado
  camposPreenchidos: Record<string, boolean>;
}

export interface Turno {
  id: string;
  date: string; // YYYY-MM-DD
  shift: ShiftKey;
  employee: string;
  outrosFuncionarios?: string[]; // usernames de colegas que também trabalharam neste turno
  // Quem só passou para consumir (ex.: o dono ou alguém que veio deixar insumos): o consumo vai para a folha
  // e aparece no fechamento, mas a pessoa não trabalhou no turno (não precisa bater ponto).
  consumidores?: string[];
  items: Record<string, ShiftItem>;
  caixa: Caixa;
  createdAt: number;
  closedAt?: number;
  fechadoPor?: string; // username de quem fechou (pode ser diferente de quem abriu)
  editado?: boolean;
  precosSnapshot: Record<string, number>;
  // Dinheiro tirado do caixa durante o turno para pagar despesas (ex.: limpeza da praça). Fica numa tabela
  // própria (turno_saidas, uma linha por saída) e é anexado ao turno ao carregar. Soma no Arrecadado:
  // o dinheiro saiu do caixa, mas não é falta.
  saidas?: SaidaCaixa[];
}

// Uma saída de dinheiro do caixa lançada no turno (nome e valor copiados da lista na hora do lançamento)
export interface SaidaCaixa {
  id: string;
  turnoId: string;
  despesaId?: string;
  nome: string;
  valor: number;
  por: string;      // username de quem lançou
  criadoEm: number;
}

// Despesa da lista "Saídas do caixa" (Produtos): só o dono e os administradores criam e mudam o valor
export interface DespesaCaixa {
  id: string;
  nome: string;
  valor: number;
  ordem: number;
}

export const totalSaidas = (t: Pick<Turno, "saidas">) => (t.saidas ?? []).reduce((s, x) => s + (x.valor || 0), 0);

export interface Funcionario {
  id: string;
  nome: string;
  username: string;
  // Só existe antes de rodar o seguranca_login.sql (depois o app não lê mais a senha do banco)
  password?: string;
  taxaHora: number; // R$/hora
  role: "employee" | "owner"; // "owner" = administrador, também acessa o Painel
  ativo?: boolean; // false = desativado: não entra no app e não aparece nas listas de trabalho (histórico é mantido)
  // true = excluído pelo dono: some de todas as listas (inclusive Equipe) e não entra no app. O registro
  // continua no banco só para o histórico (turnos, pontos, folha) seguir mostrando o nome certo.
  excluido?: boolean;
  // Overrides pessoais (se ausentes, usa os valores padrão gerais em configGeral)
  transporteIda?: number;
  transporteVolta?: number;
  refeicao?: number;
  // Ajustes manuais de folha, lançados pelo dono
  valorDiaria?: number; // valor fixo por diária trabalhada (opcional, além/no lugar da taxa por hora)
  desconto?: number;    // desconto fixo a aplicar no valor a receber
  adicional?: number;   // valor adicional/bônus a aplicar no valor a receber
}

export interface PontoConsumoItem { productId: string; qty: number; }
export interface Ponto {
  id: string;
  employeeUsername: string;
  date: string;
  entrada: string; // HH:MM
  saida: string;
  transporte: number;
  refeicao: number;
  colegas: string[];
  consumo: PontoConsumoItem[];
}

// Registro que guarda só o consumo da pessoa (sem bater ponto): entrada = saída e sem transporte/refeição.
// Não conta como ponto (horas, diária, fechamento do turno), mas o consumo entra normalmente no desconto.
export function ehSoConsumo(p: Pick<Ponto, "entrada" | "saida" | "transporte" | "refeicao">): boolean {
  return p.entrada.slice(0, 5) === p.saida.slice(0, 5) && p.transporte === 0 && p.refeicao === 0;
}

// Usuário comparado sem espaços nas pontas e sem diferença de maiúsculas/minúsculas
export const normalizarUsuario = (u: string) => u.trim().toLowerCase();

// Fechamento às cegas: só o dono e os administradores veem o resultado do caixa (esperado, arrecadado,
// diferença) e os valores em R$ das vendas. O funcionário só conta e lança, sem saber quanto "deveria dar".
export const veResultadoCaixa = (u: { role: string } | null | undefined) => u?.role === "owner";

// Quem usa as telas de Turno e Ponto: funcionários e também os funcionários cadastrados como
// Administrador (que além disso têm o Painel). O usuário "dono" fica só no Painel.
export const usaTurnoEPonto = (u: { role: string; username: string } | null | undefined) =>
  !!u && (u.role !== "owner" || normalizarUsuario(u.username) !== "dono");

export interface User {
  role: "owner" | "employee";
  username: string;
  nome?: string;
}

export interface ConfigGeral {
  transporteIda: number;
  transporteVolta: number;
  refeicao: number;
}

export interface DescontoConfig {
  percentual: number; // 0-100: percentual de desconto sobre o preço cheio
  limite?: number;    // quantidade máxima por registro de consumo com esse desconto (opcional)
}

export interface Retirada {
  id: string;
  date: string;   // YYYY-MM-DD
  valor: number;
  motivo: string;
  criadoEm: number;
  // De onde saiu o valor: caixa em dinheiro (padrão) ou saldo de uma das maquininhas de cartão
  origem?: "dinheiro" | "maq1" | "maq2";
  // "inclusao" = dinheiro colocado no caixa (soma); ausente/"retirada" = dinheiro tirado do caixa (subtrai).
  // Inclusão só existe para dinheiro.
  tipo?: "retirada" | "inclusao";
}

export const ehInclusao = (r: Pick<Retirada, "tipo">) => r.tipo === "inclusao";

// Movimentos de dinheiro do caixa (só origem "dinheiro"): total retirado e total incluído
export function movimentosDinheiro(lista: Retirada[]): { retirado: number; incluido: number } {
  let retirado = 0, incluido = 0;
  for (const r of lista) {
    if ((r.origem ?? "dinheiro") !== "dinheiro") continue;
    if (ehInclusao(r)) incluido += r.valor;
    else retirado += r.valor;
  }
  return { retirado, incluido };
}

// Adicional/desconto de UMA semana de um funcionário (lançado no fechamento semanal da folha)
// Itens da folha semanal que não são de um funcionário (só dono/administrador):
// - "extra": pagamento extra da semana (descrição/motivo + valor), somado ao total a pagar;
// - "fornecedor": preço pago ao fornecedor por unidade de um produto (fardo de cana, gelo) naquela semana.
export interface ItemSemana {
  id: string;
  semana: string; // segunda-feira da semana (AAAA-MM-DD)
  tipo: "extra" | "fornecedor";
  descricao?: string;
  productId?: string;
  valor: number;
}

export interface AjusteFolha {
  adicional: number;
  desconto: number;
  observacao?: string;
}

export interface TaxasMaquininha {
  maq1: number; // percentual cobrado pela maquininha 1 (taxa da operadora)
  maq2: number;
  nome1?: string; // nome escolhido pelo dono (ex.: nome do banco); vazio = "Maquininha 1"
  nome2?: string;
}

// Nome de exibição da maquininha (o dono pode trocar para o nome do banco em Pagamentos)
export function nomeMaquina(t: TaxasMaquininha, which: "maq1" | "maq2"): string {
  const n = (which === "maq1" ? t.nome1 : t.nome2)?.trim();
  return n ? n : which === "maq1" ? "Maquininha 1" : "Maquininha 2";
}

export interface State {
  turnoAtivo: Turno | null;
  historico: Turno[];
  precos: Record<string, number>;
  bebidas: Product[]; // extra drinks added by owner
  funcionarios: Funcionario[];
  pontos: Ponto[];
  currentUser: User | null;
  removedProductIds: string[]; // removed drinks
  estoqueQtd: Record<string, number>;     // quantidade em estoque definida pelo dono
  estoqueMinimo: Record<string, number>;  // limite mínimo p/ alerta de estoque baixo
  configGeral: ConfigGeral; // valores padrão de transporte/refeição, controlados pelo dono
  selectedDate: string; // data selecionada, compartilhada entre os menus Turno e Ponto
  // Desconto de consumo por funcionário e por produto: username -> productId -> config.
  // Quando não há entrada aqui, usa o padrão (grátis se freeForEmployee, senão 50%).
  descontosPorFuncionario: Record<string, Record<string, DescontoConfig>>;
  retiradas: Retirada[]; // retiradas de dinheiro do caixa (com motivo)
  taxasMaquininha: TaxasMaquininha; // percentual cobrado por cada maquininha
  ajustesFolha: Record<string, AjusteFolha>; // "username|segunda-feira da semana" -> ajuste da semana
  itensSemana: Record<string, ItemSemana>;   // pagamentos extras e preços de fornecedor, por id
  despesasCaixa: DespesaCaixa[];             // lista de saídas do caixa (limpeza da praça...) com o valor
  // true depois que o login e os dados guardados no navegador foram lidos. Até lá as telas não
  // redirecionam ninguém — antes, recarregar a página (F5) jogava o usuário para o login/Painel.
  hidratado?: boolean;
}

const STORAGE_KEY = "barraca_v7";

const initialState = (): State => {
  const precos: Record<string, number> = {};
  DEFAULT_PRODUCTS.forEach((p) => (precos[p.id] = p.price));
  return {
    turnoAtivo: null,
    historico: [],
    precos,
    bebidas: [],
    funcionarios: [],
    pontos: [],
    currentUser: null,
    removedProductIds: [],
    estoqueQtd: {},
    estoqueMinimo: {},
    configGeral: { transporteIda: 0, transporteVolta: 0, refeicao: 15 },
    selectedDate: todayISO(),
    descontosPorFuncionario: {},
    retiradas: [],
    taxasMaquininha: { maq1: 0, maq2: 0 },
    ajustesFolha: {},
    itensSemana: {},
    despesasCaixa: [],
  };
};

type Action =
  | { type: "HYDRATE"; state: State | null }
  | { type: "LOGIN"; user: User }
  | { type: "LOGOUT" }
  | { type: "START_SHIFT"; shift: ShiftKey; date: string; employee: string; outrosFuncionarios?: string[] }
  | { type: "UPDATE_ITEM"; productId: string; patch: Partial<ShiftItem> }
  | { type: "SYNC_TURNO_ITEMS"; products: Product[] }
  | { type: "UPDATE_CAIXA"; patch: Partial<Caixa> }
  | { type: "UPDATE_MAQ"; which: "maq1" | "maq2"; patch: Partial<MaquininhaState> }
  | { type: "CLOSE_SHIFT" }
  | { type: "DISCARD_SHIFT" }
  | { type: "DELETE_TURNO"; id: string }
  | { type: "EDIT_HIST"; id: string; turno: Turno }
  | { type: "EDIT_ATIVO"; turno: Turno }
  // Dono corrigiu um turno fechado: repassa ao turno seguinte o que ele herdou (dinheiro do caixa anterior,
  // moedas inicial, valor anterior das maquininhas e a entrada dos produtos), sem mexer no estoque
  | { type: "AJUSTAR_HERANCA"; id: string; bases?: { maq1?: number; maq2?: number }; caixaFimPrev?: number; moedasInicial?: number; entradas?: Record<string, number> }
  | { type: "ADD_FUNC"; f: Funcionario }
  | { type: "REMOVE_FUNC"; id: string }
  | { type: "UPDATE_FUNC"; id: string; patch: Partial<Funcionario> }
  | { type: "SET_FUNCIONARIOS"; funcionarios: Funcionario[] }
  | { type: "SET_TURNOS_FROM_DB"; turnoAtivo: Turno | null; historico: Turno[] }
  | { type: "SET_TURNO_ATIVO_FROM_DB"; turnoAtivo: Turno | null }
  | { type: "SET_PONTOS_FROM_DB"; pontos: Ponto[] }
  | { type: "ATUALIZAR_PONTOS_RECENTES"; desde: string; pontos: Ponto[]; manterIds: string[] }
  | { type: "ATUALIZAR_HISTORICO_RECENTE"; desde: string; historico: Turno[] }
  | { type: "SET_RETIRADAS_FROM_DB"; retiradas: Retirada[] }
  | { type: "SET_DESCONTOS_FROM_DB"; descontos: Record<string, Record<string, DescontoConfig>> }
  | { type: "SET_CONFIG_FROM_DB"; configGeral: ConfigGeral; taxasMaquininha: TaxasMaquininha }
  | {
      type: "SET_PRODUTOS_FROM_DB";
      precos: Record<string, number>;
      bebidas: Product[];
      removedProductIds?: string[]; // ausente = banco ainda sem a coluna "ativo"
      estoqueQtd: Record<string, number>;
      estoqueMinimo: Record<string, number>;
    }
  | { type: "ADD_PONTO"; p: Ponto }
  | { type: "REMOVE_PONTO"; id: string }
  | { type: "UPDATE_PONTO"; id: string; patch: Partial<Pick<Ponto, "date" | "entrada" | "saida" | "transporte" | "refeicao">> }
  | { type: "UPDATE_PONTO_CONSUMO"; pontoId: string; productId: string; qty: number }
  | { type: "SET_PRICE"; productId: string; price: number }
  | { type: "SET_ESTOQUE_QTD"; productId: string; qtd: number }
  | { type: "SET_ESTOQUE_MINIMO"; productId: string; minimo: number }
  | { type: "SET_CONFIG_GERAL"; patch: Partial<ConfigGeral> }
  | { type: "SET_SELECTED_DATE"; date: string }
  | { type: "SET_DESCONTO_FUNCIONARIO"; username: string; productId: string; patch: Partial<DescontoConfig> }
  | { type: "REMOVE_DESCONTO_FUNCIONARIO"; username: string; productId: string }
  | { type: "ADD_RETIRADA"; r: Retirada }
  | { type: "REMOVE_RETIRADA"; id: string }
  | { type: "SET_TAXAS_MAQUININHA"; patch: Partial<TaxasMaquininha> }
  | { type: "SET_AJUSTE_FOLHA"; username: string; semana: string; patch: Partial<AjusteFolha> }
  | { type: "SET_AJUSTES_FOLHA_FROM_DB"; ajustes: Record<string, AjusteFolha> }
  | { type: "SET_ITEM_SEMANA"; item: ItemSemana }
  | { type: "REMOVE_ITEM_SEMANA"; id: string }
  | { type: "SET_ITENS_SEMANA_FROM_DB"; itens: ItemSemana[]; manterIds: string[] }
  // Saídas de dinheiro do caixa no turno (aberto ou fechado) e a lista de despesas
  | { type: "ADD_SAIDA"; saida: SaidaCaixa }
  // Pessoa que só passou para consumir (não trabalhou no turno): entra no fechamento sem exigir ponto
  | { type: "ADD_CONSUMIDOR_TURNO"; turnoId: string; username: string }
  | { type: "REMOVE_SAIDA"; turnoId: string; id: string }
  | { type: "SET_DESPESAS_FROM_DB"; despesas: DespesaCaixa[] }
  | { type: "SALVAR_DESPESA"; d: DespesaCaixa }
  | { type: "REMOVE_DESPESA"; id: string }
  | { type: "ADD_PRODUCT"; b: Product }
  | { type: "REMOVE_PRODUCT"; productId: string };

function persist(s: State) {
  try {
    const { hidratado: _h, ...salvar } = s;
    // Senha nunca fica guardada no navegador
    const funcionarios = s.funcionarios.map(({ password: _p, ...f }) => f);
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...salvar, funcionarios }));
  } catch {}
}

// ---- Conversão entre o formato do app (camelCase) e o formato das tabelas no Supabase (snake_case) ----
function funcionarioFromRow(row: any): Funcionario {
  return {
    id: row.id,
    nome: row.nome,
    username: row.username,
    password: row.password,
    taxaHora: row.taxa_hora,
    role: row.role === "owner" ? "owner" : "employee",
    ativo: row.ativo !== false,
    excluido: row.excluido === true,
    transporteIda: row.transporte_ida ?? undefined,
    transporteVolta: row.transporte_volta ?? undefined,
    refeicao: row.refeicao ?? undefined,
    valorDiaria: row.valor_diaria ?? undefined,
    desconto: row.desconto ?? undefined,
    adicional: row.adicional ?? undefined,
  };
}

const COLUNAS_FUNCIONARIO =
  "id,nome,username,taxa_hora,role,ativo,transporte_ida,transporte_volta,refeicao,valor_diaria,desconto,adicional,created_at";

// Envia para o Supabase o que mudou nos funcionários. Roda "em segundo plano": a tela já foi
// atualizada na hora (não espera a internet); se der erro de conexão, avisa no console.
async function sincronizarFuncionario(a: Action) {
  try {
    if (a.type === "ADD_FUNC") {
      const { error } = await supabase.from("funcionarios").insert({
        id: a.f.id,
        nome: a.f.nome,
        username: a.f.username,
        password: a.f.password, // o banco criptografa (seguranca_login.sql)
        taxa_hora: a.f.taxaHora,
        role: a.f.role,
        transporte_ida: a.f.transporteIda ?? null,
        transporte_volta: a.f.transporteVolta ?? null,
        refeicao: a.f.refeicao ?? null,
        valor_diaria: a.f.valorDiaria ?? null,
        desconto: a.f.desconto ?? null,
        adicional: a.f.adicional ?? null,
      });
      // 23505 = já existe: o envio anterior chegou ao banco antes da internet cair (é um reenvio)
      if (error && error.code !== "23505") throw error;
    } else if (a.type === "UPDATE_FUNC") {
      const patch: Record<string, unknown> = {};
      if ("nome" in a.patch) patch.nome = a.patch.nome;
      if ("username" in a.patch) patch.username = a.patch.username;
      if ("password" in a.patch) patch.password = a.patch.password;
      if ("taxaHora" in a.patch) patch.taxa_hora = a.patch.taxaHora;
      if ("role" in a.patch) patch.role = a.patch.role;
      if ("ativo" in a.patch) patch.ativo = a.patch.ativo !== false;
      if ("excluido" in a.patch) patch.excluido = a.patch.excluido === true;
      if ("transporteIda" in a.patch) patch.transporte_ida = a.patch.transporteIda ?? null;
      if ("transporteVolta" in a.patch) patch.transporte_volta = a.patch.transporteVolta ?? null;
      if ("refeicao" in a.patch) patch.refeicao = a.patch.refeicao ?? null;
      if ("valorDiaria" in a.patch) patch.valor_diaria = a.patch.valorDiaria ?? null;
      if ("desconto" in a.patch) patch.desconto = a.patch.desconto ?? null;
      if ("adicional" in a.patch) patch.adicional = a.patch.adicional ?? null;
      if (Object.keys(patch).length > 0) {
        const { error } = await supabase.from("funcionarios").update(patch).eq("id", a.id);
        if (error) throw error;
      }
    } else if (a.type === "REMOVE_FUNC") {
      const { error } = await supabase.from("funcionarios").delete().eq("id", a.id);
      if (error) throw error;
    }
  } catch (e) {
    if (a.type === "UPDATE_FUNC" && "excluido" in a.patch && String((e as any)?.message ?? "").includes("excluido")) {
      alert("Para excluir funcionários o banco precisa da coluna 'excluido'. Rode o arquivo excluir_funcionario.sql no SQL Editor do Supabase e exclua de novo (até lá a exclusão vale só neste aparelho).");
      return;
    }
    if (a.type === "UPDATE_FUNC" && "ativo" in a.patch && String((e as any)?.message ?? "").includes("ativo")) {
      alert("Para ativar/desativar funcionários o banco precisa da coluna 'ativo'. Rode o arquivo adicionar_ativo.sql no SQL Editor do Supabase (até lá a mudança vale só neste aparelho).");
    }
    throw e; // a fila decide: sem internet → reenvia; recusado pelo servidor → avisa na tela
  }
}

// Busca linhas de uma tabela filha em lotes de ids e com paginação (.range), porque o Supabase/PostgREST
// devolve no máximo 1000 linhas por requisição — sem isso, itens de turnos antigos eram descartados em silêncio.
// O Supabase devolve no máximo 1000 linhas por consulta: sem paginar, os registros mais antigos
// (pontos com consumo, turnos fechados) sumiam do app quando a tabela passava desse tamanho.
async function buscarTodos(
  consulta: () => any, // nova consulta a cada página (select + filtros + ordem)
): Promise<{ data: any[]; error: any }> {
  const PAG = 1000;
  const out: any[] = [];
  for (let de = 0; ; de += PAG) {
    const { data, error } = await consulta().range(de, de + PAG - 1);
    if (error) return { data: out, error };
    out.push(...(data ?? []));
    if (!data || data.length < PAG) return { data: out, error: null };
  }
}

async function buscarEmLotes(tabela: string, coluna: string, ids: string[]): Promise<any[]> {
  const out: any[] = [];
  const LOTE = 10, PAG = 1000;
  for (let i = 0; i < ids.length; i += LOTE) {
    const parte = ids.slice(i, i + LOTE);
    for (let de = 0; ; de += PAG) {
      const { data, error } = await supabase.from(tabela).select("*").in(coluna, parte)
        .order(coluna, { ascending: true }).range(de, de + PAG - 1);
      if (error) {
        // eslint-disable-next-line no-console
        console.error(`Falha ao carregar ${tabela}:`, error);
        break;
      }
      out.push(...(data ?? []));
      if (!data || data.length < PAG) break;
    }
  }
  return out;
}

// ---- Conversão de Turno (app) <-> tabelas "turnos" e "turno_itens" (Supabase) ----
function shiftItemFromRow(row: any): ShiftItem {
  return {
    entrada: row.entrada,
    chegada: row.chegada,
    sobra: row.sobra,
    consumo: row.consumo,
    consumoEst: row.consumo_est ?? undefined,
    descarte: row.descarte,
  };
}

function itemToRow(turnoId: string, productId: string, it: ShiftItem) {
  return {
    turno_id: turnoId,
    product_id: productId,
    entrada: it.entrada,
    chegada: it.chegada,
    sobra: it.sobra,
    consumo: it.consumo,
    consumo_est: it.consumoEst ?? null,
    descarte: it.descarte,
  };
}

// Quem só passou para consumir fica guardado no campos_preenchidos do turno (coluna que já existe)
const PREFIXO_SO_CONSUMO = "soConsumo:";

function caixaFromRow(row: any): Caixa {
  return {
    dinheiroFinal: row.dinheiro_final,
    dinheiroMalote: row.dinheiro_malote,
    moedasInicial: row.moedas_inicial,
    moedasFinal: row.moedas_final,
    pix: row.pix,
    voucher: row.voucher,
    maq1: { base: row.maq1_base, display: row.maq1_display, ate00: row.maq1_ate00 ?? undefined, apos00: row.maq1_apos00 ?? undefined },
    maq2Ativa: row.maq2_ativa,
    maq2: { base: row.maq2_base, display: row.maq2_display, ate00: row.maq2_ate00 ?? undefined, apos00: row.maq2_apos00 ?? undefined },
    caixaFimPrev: row.caixa_fim_prev,
    camposPreenchidos: Object.fromEntries(Object.entries((row.campos_preenchidos ?? {}) as Record<string, boolean>).filter(([k]) => !k.startsWith(PREFIXO_SO_CONSUMO))),
  };
}

function turnoFromRow(row: any, items: Record<string, ShiftItem>): Turno {
  return {
    id: row.id,
    date: row.date,
    shift: row.shift,
    employee: row.employee_username,
    outrosFuncionarios: row.outros_funcionarios ?? [],
    items,
    caixa: caixaFromRow(row),
    createdAt: new Date(row.created_at).getTime(),
    closedAt: row.closed_at ? new Date(row.closed_at).getTime() : undefined,
    fechadoPor: row.fechado_por ?? undefined,
    consumidores: Object.keys(row.campos_preenchidos ?? {}).filter((k) => k.startsWith(PREFIXO_SO_CONSUMO)).map((k) => k.slice(PREFIXO_SO_CONSUMO.length)),
    editado: row.editado ?? false,
    precosSnapshot: row.precos_snapshot ?? {},
  };
}

function turnoToRow(t: Turno) {
  const c = t.caixa;
  return {
    id: t.id,
    date: t.date,
    shift: t.shift,
    employee_username: t.employee,
    outros_funcionarios: t.outrosFuncionarios ?? [],
    dinheiro_final: c.dinheiroFinal,
    dinheiro_malote: c.dinheiroMalote,
    moedas_inicial: c.moedasInicial,
    moedas_final: c.moedasFinal,
    pix: c.pix,
    voucher: c.voucher,
    caixa_fim_prev: c.caixaFimPrev,
    maq1_base: c.maq1.base,
    maq1_display: c.maq1.display,
    maq1_ate00: c.maq1.ate00 ?? null,
    maq1_apos00: c.maq1.apos00 ?? null,
    maq2_ativa: c.maq2Ativa,
    maq2_base: c.maq2.base,
    maq2_display: c.maq2.display,
    maq2_ate00: c.maq2.ate00 ?? null,
    maq2_apos00: c.maq2.apos00 ?? null,
    // Quem só passou para consumir vai junto, como "soConsumo:<usuario>" (não precisa de coluna nova no banco)
    campos_preenchidos: { ...c.camposPreenchidos, ...Object.fromEntries((t.consumidores ?? []).map((u) => [PREFIXO_SO_CONSUMO + u, true])) },
    precos_snapshot: t.precosSnapshot,
    closed_at: t.closedAt ? new Date(t.closedAt).toISOString() : null,
    editado: t.editado ?? false,
    // Só vai quando existe (precisa do adicionar_fechado_por.sql; sem a coluna, o turno é salvo sem ele)
    ...(t.fechadoPor ? { fechado_por: t.fechadoPor } : {}),
  };
}

// Salva o turno inteiro (caixa + todos os itens) no Supabase. Essa função é a mesma tanto para
// turno aberto (vai sendo chamada aos poucos, com um pequeno atraso) quanto para turno fechado
// ou corrigido pelo dono (chamada na hora).
// Produtos do turno alterados NESTE aparelho (e quais campos), para enviar só isso. Antes o turno inteiro
// era regravado a cada mudança: se outra pessoa tinha lançado um descarte ou consumo em outro celular,
// a próxima digitação aqui apagava o lançamento dela. "todos" = enviar todos os produtos (abertura,
// correção do dono).
export type ItensAlterados = "todos" | Record<string, string[]>;

export function unirItensAlterados(a: ItensAlterados, b: ItensAlterados): ItensAlterados {
  if (a === "todos" || b === "todos") return "todos";
  const out: Record<string, string[]> = { ...a };
  for (const [pid, campos] of Object.entries(b)) out[pid] = Array.from(new Set([...(out[pid] ?? []), ...campos]));
  return out;
}

const COLUNA_ITEM: Record<string, string> = {
  entrada: "entrada", chegada: "chegada", sobra: "sobra", consumo: "consumo", consumoEst: "consumo_est", descarte: "descarte",
};

async function sincronizarTurnoCompleto(t: Turno, itens: ItensAlterados = "todos") {
  try {
    // Foto de turno ABERTO de um turno que no sistema já está FECHADO (ex.: envio antigo parado num celular):
    // não envia — senão reabriria o fechamento com os dados velhos (caso da noite de 18/11 da Jaqueline)
    if (!t.closedAt) {
      const { data: noBanco, error: errConf } = await supabase.from("turnos").select("closed_at").eq("id", t.id).limit(1);
      if (errConf) throw errConf;
      if (noBanco?.[0]?.closed_at) {
        // eslint-disable-next-line no-console
        console.warn("Envio antigo de turno já fechado no sistema foi ignorado:", t.date, t.shift);
        return;
      }
    }
    let { error: errTurno } = await supabase.from("turnos").upsert(turnoToRow(t), { onConflict: "id" });
    if (errTurno && t.fechadoPor && ehColunaFaltando(errTurno)) {
      // Banco ainda sem a coluna "fechado_por": salva o turno sem ela (nada se perde do fechamento)
      ({ error: errTurno } = await supabase.from("turnos").upsert(turnoToRow({ ...t, fechadoPor: undefined }), { onConflict: "id" }));
    }
    if (errTurno) throw errTurno;
    if (itens !== "todos") {
      // Só os campos alterados aqui, produto por produto (não apaga o que outro aparelho lançou)
      for (const [productId, campos] of Object.entries(itens)) {
        const it = t.items[productId];
        if (!it) continue;
        const row: Record<string, unknown> = {};
        for (const c of campos) if (COLUNA_ITEM[c]) row[COLUNA_ITEM[c]] = (it as any)[c] ?? null;
        if (Object.keys(row).length === 0) continue;
        const { data, error } = await supabase.from("turno_itens").update(row)
          .eq("turno_id", t.id).eq("product_id", productId).select("product_id");
        if (error) throw error;
        if (!data || data.length === 0) {
          // Produto ainda não existe no turno do banco (ex.: cadastrado com o turno aberto): cria a linha inteira
          const { error: errNovo } = await supabase.from("turno_itens").upsert(itemToRow(t.id, productId, it), { onConflict: "turno_id,product_id" });
          if (errNovo) throw errNovo;
        }
      }
      return;
    }
    const itemRows = Object.entries(t.items).map(([productId, it]) => itemToRow(t.id, productId, it));
    if (itemRows.length > 0) {
      // onConflict explícito: turno_itens tem chave composta (turno_id + product_id)
      const { error: errItens } = await supabase
        .from("turno_itens")
        .upsert(itemRows, { onConflict: "turno_id,product_id" });
      if (errItens) throw errItens;
    }
  } catch (e) {
    throw e; // a fila decide: sem internet → reenvia; recusado pelo servidor → avisa na tela
  }
}

// Remove um turno do Supabase (usado quando o funcionário descarta o turno sem fechar).
// Os itens do turno somem junto, automaticamente (configurado no banco).
async function excluirTurnoSupabase(turnoId: string) {
  try {
    const { error } = await supabase.from("turnos").delete().eq("id", turnoId);
    if (error) throw error;
  } catch (e) {
    throw e; // a fila decide: sem internet → reenvia; recusado pelo servidor → avisa na tela
  }
}

// ---- Conversão de Ponto (app) <-> tabelas "pontos" e "ponto_consumo" (Supabase) ----
function pontoFromRow(row: any, consumo: PontoConsumoItem[]): Ponto {
  return {
    id: row.id,
    employeeUsername: row.employee_username,
    date: row.date,
    entrada: String(row.entrada).slice(0, 5), // o banco guarda "18:00:00"; o app usa "18:00"
    saida: String(row.saida).slice(0, 5),
    transporte: row.transporte,
    refeicao: row.refeicao,
    colegas: row.colegas ?? [],
    consumo,
  };
}

// Ponto e seu consumo mudam pouco (um lançamento por dia, raramente editado depois), então
// aqui sincronizamos na hora, sem atraso — diferente do turno, que muda a cada tecla digitada.
async function sincronizarPonto(a: Action) {
  try {
    if (a.type === "ADD_PONTO") {
      // upsert (e não insert): se a internet cair no meio e o envio for repetido, não duplica nem dá erro
      const { error: errPonto } = await supabase.from("pontos").upsert({
        id: a.p.id,
        employee_username: a.p.employeeUsername,
        date: a.p.date,
        entrada: a.p.entrada,
        saida: a.p.saida,
        transporte: a.p.transporte,
        refeicao: a.p.refeicao,
        colegas: a.p.colegas,
      }, { onConflict: "id" });
      if (errPonto) throw errPonto;
      if (a.p.consumo.length > 0) {
        const rows = a.p.consumo.map((c) => ({ ponto_id: a.p.id, product_id: c.productId, qty: c.qty }));
        const { error: errConsumo } = await supabase.from("ponto_consumo").upsert(rows, { onConflict: "ponto_id,product_id" });
        if (errConsumo) throw errConsumo;
      }
    } else if (a.type === "UPDATE_PONTO") {
      // Correção feita pelo dono (folha semanal): data, horários, transporte e refeição
      const row: Record<string, unknown> = {};
      if (a.patch.date !== undefined) row.date = a.patch.date;
      if (a.patch.entrada !== undefined) row.entrada = a.patch.entrada;
      if (a.patch.saida !== undefined) row.saida = a.patch.saida;
      if (a.patch.transporte !== undefined) row.transporte = a.patch.transporte;
      if (a.patch.refeicao !== undefined) row.refeicao = a.patch.refeicao;
      const { error } = await supabase.from("pontos").update(row).eq("id", a.id);
      if (error) throw error;
    } else if (a.type === "REMOVE_PONTO") {
      // ponto_consumo some junto (on delete cascade, configurado no banco)
      const { error } = await supabase.from("pontos").delete().eq("id", a.id);
      if (error) throw error;
    } else if (a.type === "UPDATE_PONTO_CONSUMO") {
      if (a.qty > 0) {
        const { error } = await supabase
          .from("ponto_consumo")
          .upsert({ ponto_id: a.pontoId, product_id: a.productId, qty: a.qty }, { onConflict: "ponto_id,product_id" });
        if (error) throw error;
      } else {
        const { error } = await supabase
          .from("ponto_consumo")
          .delete().eq("ponto_id", a.pontoId).eq("product_id", a.productId);
        if (error) throw error;
      }
    }
  } catch (e) {
    throw e; // a fila decide: sem internet → reenvia; recusado pelo servidor → avisa na tela
  }
}

function reducer(s: State, a: Action): State {
  let n: State;
  switch (a.type) {
    case "HYDRATE": {
      if (!a.state) return { ...s, hidratado: true }; // nada salvo neste aparelho
      // Migração defensiva: preenche campos novos que podem não existir em saves antigos
      const migrated = { ...a.state, hidratado: true };
      if (!migrated.estoqueQtd) migrated.estoqueQtd = {};
      if (!migrated.estoqueMinimo) migrated.estoqueMinimo = {};
      if (!migrated.configGeral) migrated.configGeral = { transporteIda: 0, transporteVolta: 0, refeicao: 15 };
      if (!migrated.selectedDate) migrated.selectedDate = todayISO();
      if (!migrated.descontosPorFuncionario) migrated.descontosPorFuncionario = {};
      if (!migrated.retiradas) migrated.retiradas = [];
      if (!migrated.taxasMaquininha) migrated.taxasMaquininha = { maq1: 0, maq2: 0 };
      if (!migrated.ajustesFolha) migrated.ajustesFolha = {};
      if (!migrated.itensSemana) migrated.itensSemana = {};
      if (!migrated.despesasCaixa) migrated.despesasCaixa = [];
      if (migrated.turnoAtivo) {
        const c = migrated.turnoAtivo.caixa as any;
        if (c.dinheiro !== undefined && c.dinheiroFinal === undefined) {
          // Converte estrutura antiga para nova
          c.dinheiroFinal  = c.dinheiro ?? 0;
          c.dinheiroMalote = 0;
          c.moedasInicial  = 0;
          c.moedasFinal    = c.moedas ?? 0;
          c.voucher        = c.voucher ?? 0;
          c.camposPreenchidos = {};
          delete c.dinheiro;
          delete c.moedas;
          delete c.caixaFim;
        }
        if (!c.camposPreenchidos) c.camposPreenchidos = {};
        if (c.voucher === undefined) c.voucher = 0;
        if (c.moedasInicial === undefined) c.moedasInicial = 0;
        if (c.moedasFinal === undefined) c.moedasFinal = 0;
        if (c.dinheiroFinal === undefined) c.dinheiroFinal = 0;
        if (c.dinheiroMalote === undefined) c.dinheiroMalote = 0;
      }
      return migrated;
    }
    case "LOGIN":
      n = { ...s, currentUser: a.user }; break;
    case "LOGOUT":
      n = { ...s, currentUser: null }; break;
    case "START_SHIFT": {
      const items: Record<string, ShiftItem> = {};
      const allProds = getAllProducts(s);
      const entradaDe = entradaHerdada(s, a.date, a.shift);
      allProds.forEach((p) => {
        items[p.id] = {
          entrada: entradaDe(p.id),
          chegada: null,
          sobra: null,
          consumo: 0,
          consumoEst: p.special ? 0 : undefined,
          descarte: 0,
        };
      });
      const caixaFimPrev = previousCaixaFim(s, a.shift, a.date);
      const bases = previousMaqBases(s, a.shift, a.date);
      const moedasInicial = previousMoedasFinal(s, a.shift, a.date);
      const turno: Turno = {
        id: crypto.randomUUID(),
        date: a.date,
        shift: a.shift,
        employee: a.employee,
        outrosFuncionarios: a.outrosFuncionarios ?? [],
        items,
        caixa: {
          dinheiroFinal: 0,
          dinheiroMalote: 0,
          moedasInicial,
          moedasFinal: 0,
          pix: 0,
          voucher: 0,
          maq1: { base: bases.maq1, display: 0, ate00: 0, apos00: 0 },
          maq2Ativa: false,
          maq2: { base: bases.maq2, display: 0, ate00: 0, apos00: 0 },
          caixaFimPrev,
          camposPreenchidos: {},
        },
        createdAt: Date.now(),
        precosSnapshot: { ...s.precos },
      };
      n = { ...s, turnoAtivo: turno }; break;
    }
    case "UPDATE_ITEM": {
      if (!s.turnoAtivo) return s;
      const items = { ...s.turnoAtivo.items };
      items[a.productId] = { ...items[a.productId], ...a.patch };
      n = { ...s, turnoAtivo: { ...s.turnoAtivo, items } };
      break;
    }
    case "SYNC_TURNO_ITEMS": {
      // Garante que todo produto do catálogo atual tenha uma entrada no turno em andamento —
      // necessário quando um produto novo é cadastrado enquanto o turno já estava aberto.
      if (!s.turnoAtivo) return s;
      const items = { ...s.turnoAtivo.items };
      let changed = false;
      const entradaDe = entradaHerdada(s, s.turnoAtivo.date, s.turnoAtivo.shift);
      for (const p of a.products) {
        if (!items[p.id]) {
          items[p.id] = {
            entrada: entradaDe(p.id),
            chegada: null,
            sobra: null,
            consumo: 0,
            descarte: 0,
            consumoEst: p.special ? 0 : undefined,
          };
          changed = true;
        }
      }
      if (!changed) return s;
      n = { ...s, turnoAtivo: { ...s.turnoAtivo, items } };
      break;
    }
    case "UPDATE_CAIXA": {
      if (!s.turnoAtivo) return s;
      n = { ...s, turnoAtivo: { ...s.turnoAtivo, caixa: { ...s.turnoAtivo.caixa, ...a.patch } } };
      break;
    }
    case "UPDATE_MAQ": {
      if (!s.turnoAtivo) return s;
      const cur = s.turnoAtivo.caixa[a.which];
      const upd = { ...cur, ...a.patch };
      n = { ...s, turnoAtivo: { ...s.turnoAtivo, caixa: { ...s.turnoAtivo.caixa, [a.which]: upd } } };
      break;
    }
    case "CLOSE_SHIFT": {
      if (!s.turnoAtivo) return s;
      const closed: Turno = { ...s.turnoAtivo, closedAt: Date.now(), fechadoPor: s.currentUser?.username };
      n = {
        ...s,
        turnoAtivo: null,
        historico: [closed, ...s.historico],
        estoqueQtd: syncEstoqueFromTurno(s.estoqueQtd, closed),
      };
      break;
    }
    case "DISCARD_SHIFT":
      n = { ...s, turnoAtivo: null }; break;
    case "DELETE_TURNO": {
      // Dono exclui um fechamento (ou o turno em andamento) para o funcionário poder abrir de novo
      // e refazer. A quantidade em estoque volta ao que era na abertura desse turno, para que a
      // "Entrada" do novo turno saia certa — mas só quando é o turno mais recente; se houver
      // turnos posteriores, o estoque atual já reflete eles e não é mexido.
      const ativo = s.turnoAtivo && s.turnoAtivo.id === a.id ? s.turnoAtivo : null;
      const fechado = s.historico.find((t) => t.id === a.id) ?? null;
      const alvo = ativo ?? fechado;
      if (!alvo) return s;
      const maisRecente = ativo
        ? true
        : !s.turnoAtivo && s.historico.every((t) => t.id === a.id || (t.closedAt ?? 0) <= (fechado!.closedAt ?? 0));
      const restante = s.historico.filter((t) => t.id !== a.id);
      let estoqueQtd = s.estoqueQtd;
      if (maisRecente && (fechado || ativo?.editado)) {
        estoqueQtd = { ...s.estoqueQtd };
        for (const [pid, it] of Object.entries(alvo.items)) estoqueQtd[pid] = it.entrada;
        // O que sobrou no histórico (período anterior) manda: assim a entrada do turno refeito
        // vem sempre da última sobra real, mesmo que a entrada do turno apagado estivesse errada/zerada.
        for (const [pid, qtd] of Object.entries(sobrasDoHistorico(restante))) estoqueQtd[pid] = qtd;
      }
      n = {
        ...s,
        turnoAtivo: ativo ? null : s.turnoAtivo,
        historico: restante,
        estoqueQtd,
      };
      break;
    }
    case "EDIT_HIST": {
      // As saídas do caixa têm lançamento próprio (ADD/REMOVE_SAIDA): a correção não as sobrescreve
      const historico = s.historico.map((t) => (t.id === a.id ? { ...a.turno, saidas: t.saidas, consumidores: t.consumidores, editado: true } : t));
      n = {
        ...s,
        historico,
        // Controle total do dono: qualquer correção feita aqui (em qualquer turno, não só o mais
        // recente) atualiza imediatamente a quantidade em estoque atual — usada como entrada dos
        // próximos turnos — para que fechamentos e contagens futuras já saiam corretos.
        estoqueQtd: syncEstoqueFromTurno(s.estoqueQtd, a.turno),
      };
      break;
    }
    case "EDIT_ATIVO": {
      if (!s.turnoAtivo || s.turnoAtivo.id !== a.turno.id) return s;
      n = {
        ...s,
        turnoAtivo: { ...a.turno, saidas: s.turnoAtivo.saidas, consumidores: s.turnoAtivo.consumidores, editado: true },
        // Correção do turno em andamento também já atualiza a quantidade em estoque atual
        estoqueQtd: syncEstoqueFromTurno(s.estoqueQtd, a.turno),
      };
      break;
    }
    case "AJUSTAR_HERANCA": {
      const ajustar = (t: Turno): Turno => {
        const items = { ...t.items };
        for (const [pid, entrada] of Object.entries(a.entradas ?? {})) if (items[pid]) items[pid] = { ...items[pid], entrada };
        return {
          ...t,
          editado: true,
          items,
          caixa: {
            ...t.caixa,
            caixaFimPrev: a.caixaFimPrev ?? t.caixa.caixaFimPrev,
            moedasInicial: a.moedasInicial ?? t.caixa.moedasInicial,
            maq1: a.bases?.maq1 != null ? { ...t.caixa.maq1, base: a.bases.maq1 } : t.caixa.maq1,
            maq2: a.bases?.maq2 != null ? { ...t.caixa.maq2, base: a.bases.maq2 } : t.caixa.maq2,
          },
        };
      };
      n = {
        ...s,
        turnoAtivo: s.turnoAtivo?.id === a.id ? ajustar(s.turnoAtivo) : s.turnoAtivo,
        historico: s.historico.map((t) => (t.id === a.id ? ajustar(t) : t)),
      };
      break;
    }
    case "ADD_FUNC":
      n = { ...s, funcionarios: [...s.funcionarios, a.f] }; break;
    case "REMOVE_FUNC":
      n = { ...s, funcionarios: s.funcionarios.filter((f) => f.id !== a.id) }; break;
    case "UPDATE_FUNC":
      n = { ...s, funcionarios: s.funcionarios.map((f) => f.id === a.id ? { ...f, ...a.patch } : f) }; break;
    case "SET_FUNCIONARIOS":
      n = { ...s, funcionarios: a.funcionarios }; break;
    case "SET_TURNOS_FROM_DB": {
      // Aparelho novo / navegador limpo: o estoque atual não existe aqui. Completa o que falta com a
      // última sobra de cada produto no histórico vindo do banco (não mexe no que já existe).
      const doHist = sobrasDoHistorico(a.historico);
      const estoqueQtd = { ...s.estoqueQtd };
      for (const [pid, qtd] of Object.entries(doHist)) {
        if (estoqueQtd[pid] === undefined) estoqueQtd[pid] = qtd;
      }
      n = { ...s, turnoAtivo: a.turnoAtivo, historico: a.historico, estoqueQtd }; break;
    }
    case "SET_TURNO_ATIVO_FROM_DB":
      // Turno em andamento atualizado do banco (o que outro aparelho lançou: descarte, consumo...)
      n = { ...s, turnoAtivo: a.turnoAtivo }; break;
    case "SET_PONTOS_FROM_DB": {
      // Mantém pontos lançados aqui que ainda não chegaram ao banco (ex.: bateu o ponto enquanto a
      // lista ainda carregava) — antes eles sumiam e o fechamento do turno reclamava do ponto.
      const idsDb = new Set(a.pontos.map((p) => p.id));
      const soLocais = s.pontos.filter((p) => !idsDb.has(p.id));
      n = { ...s, pontos: [...soLocais, ...a.pontos] }; break;
    }
    case "ATUALIZAR_PONTOS_RECENTES": {
      // Atualização periódica: pontos a partir de "desde" vêm do banco (o que outros aparelhos lançaram,
      // corrigiram ou apagaram); os mais antigos ficam como estão. Mantém os lançados aqui há pouco
      // que talvez ainda não apareçam na consulta.
      const idsDb = new Set(a.pontos.map((p) => p.id));
      const manter = new Set(a.manterIds);
      const antigos = s.pontos.filter((p) => p.date < a.desde);
      const recentesLocais = s.pontos.filter((p) => p.date >= a.desde && !idsDb.has(p.id) && manter.has(p.id));
      n = { ...s, pontos: [...recentesLocais, ...a.pontos, ...antigos.filter((p) => !idsDb.has(p.id))] }; break;
    }
    case "ATUALIZAR_HISTORICO_RECENTE": {
      const idsDb = new Set(a.historico.map((t) => t.id));
      const antigos = s.historico.filter((t) => t.date < a.desde && !idsDb.has(t.id));
      n = { ...s, historico: [...a.historico, ...antigos] }; break;
    }
    case "SET_RETIRADAS_FROM_DB":
      n = { ...s, retiradas: a.retiradas }; break;
    case "SET_DESCONTOS_FROM_DB":
      n = { ...s, descontosPorFuncionario: a.descontos }; break;
    case "SET_CONFIG_FROM_DB":
      n = {
        ...s,
        configGeral: a.configGeral,
        // os nomes escolhidos neste aparelho valem se o banco ainda não tem as colunas dos nomes
        taxasMaquininha: {
          ...a.taxasMaquininha,
          nome1: a.taxasMaquininha.nome1 ?? s.taxasMaquininha.nome1,
          nome2: a.taxasMaquininha.nome2 ?? s.taxasMaquininha.nome2,
        },
      };
      break;
    case "SET_PRODUTOS_FROM_DB": {
      // O banco manda nos preços, produtos cadastrados e estoque — assim todos os aparelhos ficam iguais.
      // Produtos cadastrados só neste aparelho (ainda não enviados) são mantidos.
      const idsDb = new Set(a.bebidas.map((b) => b.id));
      const soLocais = s.bebidas.filter((b) => !idsDb.has(b.id));
      const removidos = a.removedProductIds
        ? Array.from(new Set([...a.removedProductIds, ...s.removedProductIds]))
        : s.removedProductIds;
      n = {
        ...s,
        precos: { ...s.precos, ...a.precos },
        bebidas: [...a.bebidas, ...soLocais],
        removedProductIds: removidos,
        estoqueQtd: { ...s.estoqueQtd, ...a.estoqueQtd },
        estoqueMinimo: { ...s.estoqueMinimo, ...a.estoqueMinimo },
      };
      break;
    }
    case "ADD_PONTO":
      n = { ...s, pontos: [a.p, ...s.pontos] }; break;
    case "REMOVE_PONTO":
      n = { ...s, pontos: s.pontos.filter((p) => p.id !== a.id) }; break;
    case "UPDATE_PONTO":
      n = { ...s, pontos: s.pontos.map((p) => (p.id === a.id ? { ...p, ...a.patch } : p)) }; break;
    case "UPDATE_PONTO_CONSUMO": {
      n = {
        ...s,
        pontos: s.pontos.map((p) => {
          if (p.id !== a.pontoId) return p;
          const others = p.consumo.filter((c) => c.productId !== a.productId);
          const consumo = a.qty > 0 ? [...others, { productId: a.productId, qty: a.qty }] : others;
          return { ...p, consumo };
        }),
      };
      break;
    }
    case "SET_PRICE":
      n = { ...s, precos: { ...s.precos, [a.productId]: a.price } }; break;
    case "SET_ESTOQUE_QTD":
      n = { ...s, estoqueQtd: { ...s.estoqueQtd, [a.productId]: a.qtd } }; break;
    case "SET_ESTOQUE_MINIMO":
      n = { ...s, estoqueMinimo: { ...s.estoqueMinimo, [a.productId]: a.minimo } }; break;
    case "SET_CONFIG_GERAL":
      n = { ...s, configGeral: { ...s.configGeral, ...a.patch } }; break;
    case "SET_SELECTED_DATE":
      n = { ...s, selectedDate: a.date }; break;
    case "SET_DESCONTO_FUNCIONARIO": {
      const doFunc = s.descontosPorFuncionario[a.username] ?? {};
      const atual = doFunc[a.productId] ?? { percentual: 50 };
      n = {
        ...s,
        descontosPorFuncionario: {
          ...s.descontosPorFuncionario,
          [a.username]: { ...doFunc, [a.productId]: { ...atual, ...a.patch } },
        },
      };
      break;
    }
    case "REMOVE_DESCONTO_FUNCIONARIO": {
      const doFunc = { ...(s.descontosPorFuncionario[a.username] ?? {}) };
      delete doFunc[a.productId];
      n = { ...s, descontosPorFuncionario: { ...s.descontosPorFuncionario, [a.username]: doFunc } };
      break;
    }
    case "ADD_RETIRADA":
      n = { ...s, retiradas: [a.r, ...s.retiradas] }; break;
    case "REMOVE_RETIRADA":
      n = { ...s, retiradas: s.retiradas.filter((r) => r.id !== a.id) }; break;
    case "SET_TAXAS_MAQUININHA":
      n = { ...s, taxasMaquininha: { ...s.taxasMaquininha, ...a.patch } }; break;
    case "SET_ITEM_SEMANA":
      n = { ...s, itensSemana: { ...s.itensSemana, [a.item.id]: a.item } }; break;
    case "REMOVE_ITEM_SEMANA": {
      const { [a.id]: _removido, ...resto } = s.itensSemana;
      n = { ...s, itensSemana: resto }; break;
    }
    case "ADD_CONSUMIDOR_TURNO": {
      const mudar = (t: Turno): Turno => t.id !== a.turnoId || (t.consumidores ?? []).includes(a.username) ? t
        : { ...t, consumidores: [...(t.consumidores ?? []), a.username] };
      n = { ...s, turnoAtivo: s.turnoAtivo ? mudar(s.turnoAtivo) : null, historico: s.historico.map(mudar) };
      break;
    }
    case "ADD_SAIDA":
    case "REMOVE_SAIDA": {
      const tid = a.type === "ADD_SAIDA" ? a.saida.turnoId : a.turnoId;
      const mudar = (t: Turno): Turno => t.id !== tid ? t : {
        ...t,
        saidas: a.type === "ADD_SAIDA"
          ? [...(t.saidas ?? []).filter((x) => x.id !== a.saida.id), a.saida]
          : (t.saidas ?? []).filter((x) => x.id !== a.id),
      };
      n = { ...s, turnoAtivo: s.turnoAtivo ? mudar(s.turnoAtivo) : null, historico: s.historico.map(mudar) };
      break;
    }
    case "SET_DESPESAS_FROM_DB":
      n = { ...s, despesasCaixa: a.despesas }; break;
    case "SALVAR_DESPESA":
      n = { ...s, despesasCaixa: [...s.despesasCaixa.filter((d) => d.id !== a.d.id), a.d].sort((x, y) => x.ordem - y.ordem || x.nome.localeCompare(y.nome)) };
      break;
    case "REMOVE_DESPESA":
      n = { ...s, despesasCaixa: s.despesasCaixa.filter((d) => d.id !== a.id) }; break;
    case "SET_ITENS_SEMANA_FROM_DB": {
      // O banco manda; ficam também os que ainda estão esperando para ser enviados deste aparelho
      const doBanco = Object.fromEntries(a.itens.map((i) => [i.id, i]));
      for (const id of a.manterIds) if (s.itensSemana[id]) doBanco[id] = s.itensSemana[id];
      n = { ...s, itensSemana: doBanco }; break;
    }
    case "SET_AJUSTE_FOLHA": {
      const k = `${a.username}|${a.semana}`;
      const atual = s.ajustesFolha[k] ?? { adicional: 0, desconto: 0 };
      n = { ...s, ajustesFolha: { ...s.ajustesFolha, [k]: { ...atual, ...a.patch } } };
      break;
    }
    case "SET_AJUSTES_FOLHA_FROM_DB":
      // Mantém os ajustes feitos aqui que ainda não chegaram ao banco; o banco vale para o resto
      n = { ...s, ajustesFolha: { ...s.ajustesFolha, ...a.ajustes } }; break;
    case "ADD_PRODUCT":
      n = { ...s, bebidas: [...s.bebidas, a.b], precos: { ...s.precos, [a.b.id]: a.b.price } }; break;
    case "REMOVE_PRODUCT":
      n = { ...s, removedProductIds: [...s.removedProductIds, a.productId] }; break;
    default:
      return s;
  }
  persist(n);
  return n;
}

const ORDEM_TURNO: Record<string, number> = { noite: 0, tarde: 1, manha: 2 };

// Ordem de exibição dos fechamentos: data mais recente primeiro e, dentro do mesmo dia,
// o último fechamento primeiro: Noite → Tarde → Manhã.
export function ordenarTurnos<T extends { date: string; shift: string }>(lista: T[]): T[] {
  return [...lista].sort((a, b) => b.date.localeCompare(a.date) || (ORDEM_TURNO[a.shift] ?? 9) - (ORDEM_TURNO[b.shift] ?? 9));
}

export function getAllProducts(s: State): Product[] {
  const all = [...DEFAULT_PRODUCTS, ...s.bebidas].filter((p) => !s.removedProductIds.includes(p.id));
  return all.map((p) => ({ ...p, price: s.precos[p.id] ?? p.price }));
}

// Percentual de desconto de consumo para um funcionário+produto específico. Sem configuração
// própria: 100% (grátis) para itens freeForEmployee, senão 50% (padrão histórico do sistema).
export function descontoPercentual(s: State, username: string, product: Product): number {
  const cfg = s.descontosPorFuncionario[username]?.[product.id];
  if (cfg) return cfg.percentual;
  return product.freeForEmployee ? 100 : 50;
}

export function limiteDescontoFuncionario(s: State, username: string, productId: string): number | undefined {
  return s.descontosPorFuncionario[username]?.[productId]?.limite;
}

// Valor a descontar do funcionário por "qty" unidades de "product". Respeita o percentual e o
// limite de unidades com desconto configurados para aquele funcionário+produto — unidades além
// do limite são cobradas pelo preço cheio.
export function valorConsumoFuncionario(s: State, username: string, product: Product, qty: number): number {
  if (qty <= 0) return 0;
  const pct = descontoPercentual(s, username, product);
  const limite = limiteDescontoFuncionario(s, username, product.id);
  if (limite != null && qty > limite) {
    const comDesconto = limite * product.price * (1 - pct / 100);
    const semDesconto = (qty - limite) * product.price;
    return comDesconto + semDesconto;
  }
  return qty * product.price * (1 - pct / 100);
}

// Limite de unidades com desconto de uma CATEGORIA (pastel, caldo, bebida...) para o funcionário:
// é o MAIOR limite definido entre os produtos daquela categoria. Esse total vale para a categoria
// inteira (somando todos os sabores) — passou dele, o excedente é pago a 100%.
// Sem nenhum limite definido na categoria = sem limite (todas as unidades com desconto).
export function limiteCategoriaFuncionario(s: State, username: string, category: string): number | undefined {
  let maior: number | undefined;
  for (const p of getAllProducts(s)) {
    if (p.category !== category) continue;
    const l = s.descontosPorFuncionario[username]?.[p.id]?.limite;
    if (l != null && (maior == null || l > maior)) maior = l;
  }
  return maior;
}

// Valor a descontar do funcionário por UM lançamento de consumo (um ponto), item a item.
// Aplica o limite por categoria: as primeiras unidades (na ordem lançada) até o limite da
// categoria têm o desconto configurado; as demais da mesma categoria pagam 100% do preço —
// inclusive a água (grátis só dentro do limite). Sem limite na categoria: vale o desconto em tudo
// (e a água continua grátis).
export function valoresConsumoPonto(
  s: State, username: string, itens: { productId: string; qty: number }[],
): Record<string, number> {
  const produtos = getAllProducts(s);
  const restante: Record<string, number> = {};
  const out: Record<string, number> = {};
  for (const it of itens) {
    const p = produtos.find((x) => x.id === it.productId);
    if (!p || it.qty <= 0) { out[it.productId] = out[it.productId] ?? 0; continue; }
    const pct = descontoPercentual(s, username, p);
    const limCat = limiteCategoriaFuncionario(s, username, p.category);
    let valor: number;
    if (limCat == null) {
      valor = it.qty * p.price * (1 - pct / 100);
    } else {
      if (restante[p.category] == null) restante[p.category] = limCat;
      const comDesc = Math.min(it.qty, restante[p.category]);
      restante[p.category] -= comDesc;
      valor = comDesc * p.price * (1 - pct / 100) + (it.qty - comDesc) * p.price;
    }
    out[it.productId] = (out[it.productId] ?? 0) + valor;
  }
  return out;
}

export function valorConsumoPonto(s: State, username: string, itens: { productId: string; qty: number }[]): number {
  return Object.values(valoresConsumoPonto(s, username, itens)).reduce((a, b) => a + b, 0);
}

// Período do dia pelo horário (mesma divisão usada no Ponto): antes das 12h manhã, até 17h tarde, depois noite
export function periodoDoHorarioKey(hhmm: string): ShiftKey {
  const [h, m] = hhmm.split(":").map(Number);
  const min = (h || 0) * 60 + (m || 0);
  // Madrugada (até 05:00) ainda é o turno da noite do dia anterior
  return min < 5 * 60 ? "noite" : min < 12 * 60 ? "manha" : min < 17 * 60 ? "tarde" : "noite";
}
export const periodoAgora = (d = new Date()) => periodoDoHorarioKey(`${d.getHours()}:${d.getMinutes()}`);
// Data do turno em andamento agora: de madrugada (até 05:00) é a noite de ONTEM
export const dataDoTurnoAgora = (d = new Date()) => {
  const p2 = (x: number) => String(x).padStart(2, "0");
  const dia = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  return d.getHours() < 5 ? somarDiasISO(dia, -1) : dia;
};

// Último turno FECHADO de verdade (pelo horário de fechamento), opcionalmente fechado até um momento.
export function ultimoFechado(s: State, ate?: number, excetoId?: string): Turno | undefined {
  return s.historico
    .filter((t) => t.id !== excetoId && t.closedAt != null && (ate == null || (t.closedAt as number) <= ate))
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))[0];
}

// De qual turno um turno NOVO herda a Entrada (sobra), o caixa, as moedas e as maquininhas.
// Turno de hoje/ontem: do último turno realmente FECHADO, pela ordem em que foram fechados — assim
// uma data gravada errada (ex.: noite aberta depois da meia-noite com a data do dia seguinte) não faz
// a manhã herdar da tarde. Turno lançado para uma data antiga (retroativo): do período anterior pela data.
export const ehTurnoRecente = (date: string) => date >= somarDiasISO(todayISO(), -1);
export function turnoAnteriorParaAbrir(s: State, date: string, shift: ShiftKey): Turno | undefined {
  if (ehTurnoRecente(date)) {
    const u = ultimoFechado(s);
    if (u) return u;
  }
  const prev = prevShift(date, shift);
  return findLastClosed(s, prev.date, prev.shift);
}

// Turno fechado imediatamente anterior a um turno (manhã ← noite de ontem, tarde ← manhã, noite ← tarde)
export function turnoAnteriorDe(s: State, t: { id?: string; date: string; shift: ShiftKey; createdAt?: number }): Turno | undefined {
  // O último fechado antes de este turno ser aberto (ordem real); sem horário de abertura, pela data
  if (t.createdAt) {
    const u = ultimoFechado(s, t.createdAt, t.id);
    if (u) return u;
  }
  const p = prevShift(t.date, t.shift);
  return s.historico.find((x) => x.id !== t.id && x.date === p.date && x.shift === p.shift);
}

// O que um turno herda do anterior: Entrada (sobra), dinheiro do caixa anterior, moedas e base das maquininhas
export function herdarDoAnterior(t: Turno, ant: Turno): Turno {
  const items: Record<string, ShiftItem> = {};
  for (const [pid, it] of Object.entries(t.items)) items[pid] = { ...it, entrada: ant.items[pid]?.sobra ?? it.entrada };
  return {
    ...t, items,
    caixa: {
      ...t.caixa,
      caixaFimPrev: (ant.caixa.dinheiroFinal ?? 0) - (ant.caixa.dinheiroMalote ?? 0),
      moedasInicial: ant.caixa.moedasFinal ?? 0,
      maq1: { ...t.caixa.maq1, base: baseHerdadaMaq(ant, "maq1") },
      maq2: { ...t.caixa.maq2, base: ant.caixa.maq2Ativa ? baseHerdadaMaq(ant, "maq2") : t.caixa.maq2.base },
    },
  };
}

export function prevShift(date: string, shift: ShiftKey): { date: string; shift: ShiftKey } {
  if (shift === "tarde") return { date, shift: "manha" };
  if (shift === "noite") return { date, shift: "tarde" };
  // manha inherits noite of previous day
  const d = new Date(date + "T00:00:00");
  d.setDate(d.getDate() - 1);
  const p = (n: number) => String(n).padStart(2, "0");
  return { date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, shift: "noite" };
}

const IDX_PERIODO: Record<string, number> = { manha: 0, tarde: 1, noite: 2 };
const chavePeriodo = (t: { date: string; shift: string }) => `${t.date}#${IDX_PERIODO[t.shift] ?? 9}`;

// Última sobra registrada de cada produto no histórico (do período mais recente para o mais antigo).
// Serve para reconstruir o estoque quando ele não existe neste aparelho (computador novo, dados do
// navegador limpos) — o histórico vem do Supabase, mas o estoque atual ficava só no navegador.
function sobrasDoHistorico(historico: Turno[]): Record<string, number> {
  const out: Record<string, number> = {};
  const ordenado = [...historico].sort((a, b) => chavePeriodo(b).localeCompare(chavePeriodo(a)));
  for (const t of ordenado) {
    for (const [pid, it] of Object.entries(t.items)) {
      if (out[pid] === undefined && it.sobra != null) out[pid] = it.sobra;
    }
  }
  return out;
}

// Entrada de cada produto para um turno na data/período informados:
// - turno novo (o mais recente): vale a quantidade em estoque atual (que o dono pode corrigir);
// - turno lançado "para trás" (já existe fechamento mais novo): vale a sobra do período anterior a ele;
// - se o estoque não existe neste aparelho, reconstrói pelas sobras do histórico.
function entradaHerdada(s: State, date: string, shift: ShiftKey): (productId: string) => number {
  // Regra: a Entrada é a SOBRA do turno imediatamente anterior (ex.: manhã de hoje = sobra da noite de
  // ontem). Antes vinha primeiro do estoque guardado no aparelho, que podia estar desatualizado (o
  // fechamento anterior feito em outro celular ainda não tinha chegado) e trazia a sobra de um turno antigo.
  const imediato = turnoAnteriorParaAbrir(s, date, shift);
  if (imediato) return (pid) => imediato.items[pid]?.sobra ?? s.estoqueQtd[pid] ?? 0;
  const alvo = chavePeriodo({ date, shift });
  const anteriores = s.historico.filter((t) => chavePeriodo(t) < alvo).sort((a, b) => chavePeriodo(b).localeCompare(chavePeriodo(a)));
  const ref = anteriores[0];
  const maisRecente = s.historico.reduce<string>((m, t) => (chavePeriodo(t) > m ? chavePeriodo(t) : m), "");
  const retroativo = !!ref && chavePeriodo(ref) !== maisRecente;
  const doHist = sobrasDoHistorico(s.historico);
  return (pid) => {
    if (retroativo && ref) return ref.items[pid]?.sobra ?? s.estoqueQtd[pid] ?? doHist[pid] ?? 0;
    return s.estoqueQtd[pid] ?? doHist[pid] ?? 0;
  };
}

// Fechamento do período informado; se não existir, o mais próximo ANTES dele (assim um turno lançado
// em data antiga herda do período anterior, e não do fechamento mais novo do histórico).
function findLastClosed(s: State, date: string, shift: ShiftKey): Turno | undefined {
  const exato = s.historico.find((t) => t.date === date && t.shift === shift);
  if (exato) return exato;
  const alvo = chavePeriodo({ date, shift });
  return s.historico
    .filter((t) => chavePeriodo(t) < alvo)
    .sort((a, b) => chavePeriodo(b).localeCompare(chavePeriodo(a)))[0];
}

// Atualiza a quantidade em estoque de cada produto com a sobra registrada no turno informado.
function syncEstoqueFromTurno(estoqueQtd: Record<string, number>, t: Turno): Record<string, number> {
  const next = { ...estoqueQtd };
  for (const [pid, it] of Object.entries(t.items)) {
    if (it.sobra != null) next[pid] = it.sobra;
  }
  return next;
}

function previousCaixaFim(s: State, shift: ShiftKey, date: string): number {
  const t = turnoAnteriorParaAbrir(s, date, shift);
  if (!t) return 0;
  // dinheiroFinal - dinheiroMalote = dinheiro que ficou no caixa
  return (t.caixa.dinheiroFinal ?? 0) - (t.caixa.dinheiroMalote ?? 0);
}

function previousMoedasFinal(s: State, shift: ShiftKey, date: string): number {
  const t = turnoAnteriorParaAbrir(s, date, shift);
  return t ? (t.caixa.moedasFinal ?? 0) : 0;
}

function previousMaqBases(s: State, shift: ShiftKey, date: string): { maq1: number; maq2: number } {
  // Noite resets → base 0 for the "após 00:00" saved value... but we treat: base = last saved display value
  // Since noite saves "apos00" as final, next shift base = that value.
  const t = turnoAnteriorParaAbrir(s, date, shift);
  if (!t) return { maq1: 0, maq2: 0 };
  const savedFrom = (m: MaquininhaState, wasNoite: boolean) => wasNoite ? (m.apos00 ?? 0) : (m.display ?? 0);
  const wasNoite = t.shift === "noite";
  return {
    maq1: savedFrom(t.caixa.maq1, wasNoite),
    maq2: t.caixa.maq2Ativa ? savedFrom(t.caixa.maq2, wasNoite) : 0,
  };
}

// Valor da maquininha que o PRÓXIMO turno herda como base: o valor exibido (dia) ou o "após 00:00"
// (noite, porque a maquininha zera à meia-noite). Maquininha 2 desligada passa 0.
export function baseHerdadaMaq(t: Turno, which: "maq1" | "maq2"): number {
  if (which === "maq2" && !t.caixa.maq2Ativa) return 0;
  const m = t.caixa[which];
  return t.shift === "noite" ? (m.apos00 ?? 0) : (m.display ?? 0);
}

// O que o turno seguinte herdou deste e mudou depois de uma correção (para repassar com AJUSTAR_HERANCA).
// Só compara: devolve as mudanças "de → para" de cada campo herdado.
export function mudancasDeHeranca(t: Turno, prox: Turno, products: { id: string; name: string }[]) {
  const dif = (a: number, b: number) => Math.abs(a - b) > 0.004;
  const caixaPara = (t.caixa.dinheiroFinal ?? 0) - (t.caixa.dinheiroMalote ?? 0);
  const moedasPara = t.caixa.moedasFinal ?? 0;
  const bases = (["maq1", "maq2"] as const)
    .map((m) => ({ m, de: prox.caixa[m].base ?? 0, para: baseHerdadaMaq(t, m) }))
    .filter((x) => (x.m === "maq1" || prox.caixa.maq2Ativa) && dif(x.de, x.para));
  const entradas = products
    .filter((p) => prox.items[p.id] && t.items[p.id]?.sobra != null)
    .map((p) => ({ id: p.id, nome: p.name, de: prox.items[p.id].entrada ?? 0, para: t.items[p.id].sobra as number }))
    .filter((x) => dif(x.de, x.para));
  return {
    caixa: dif(prox.caixa.caixaFimPrev ?? 0, caixaPara) ? { de: prox.caixa.caixaFimPrev ?? 0, para: caixaPara } : null,
    moedas: dif(prox.caixa.moedasInicial ?? 0, moedasPara) ? { de: prox.caixa.moedasInicial ?? 0, para: moedasPara } : null,
    bases,
    entradas,
  };
}

// Turno logo depois deste (próximo período com turno lançado: fechado ou em andamento)
export function turnoSeguinte(s: State, t: Turno): Turno | undefined {
  const alvo = chavePeriodo(t);
  return [...s.historico, ...(s.turnoAtivo ? [s.turnoAtivo] : [])]
    .filter((x) => x.id !== t.id && chavePeriodo(x) > alvo)
    .sort((a, b) => chavePeriodo(a).localeCompare(chavePeriodo(b)))[0];
}

// --------- Selectors / calculations ---------

export function vendeu(item: ShiftItem): number | null {
  // Considera preenchido se sobra, consumo, consumoEst ou descarte foram tocados
  const filled =
    item.sobra != null ||
    item.consumo > 0 ||
    (item.consumoEst != null && item.consumoEst > 0) ||
    item.descarte > 0;
  if (!filled) return null;
  const sobra = item.sobra ?? 0;
  // consumoEst = consumo do estabelecimento (gelo p/ gelar bebidas) → sai do estoque mas não é venda
  const total =
    item.entrada + (item.chegada ?? 0) - sobra - item.consumo - (item.consumoEst ?? 0) - item.descarte;
  return Math.max(0, total);
}

// O que saiu do estoque sem ser vendido: consumo dos funcionários, consumo da barraca (gelo) e descarte
export const saidasSemVenda = (item: ShiftItem) => (item.consumo || 0) + (item.consumoEst || 0) + (item.descarte || 0);

// Disponível = entrada + chegada − consumo − descarte (é o máximo que pode sobrar)
export const disponivelItem = (item: ShiftItem) => item.entrada + (item.chegada ?? 0) - saidasSemVenda(item);

export function sobraOverflow(item: ShiftItem): boolean {
  return item.sobra != null && item.sobra > disponivelItem(item) + 1e-9;
}

// useLivePrice = true → usa o preço atual (state.precos), refletindo correções do dono em tempo real.
// useLivePrice = false (padrão) → usa o preço congelado no início do turno (precosSnapshot), preservando a
// exatidão dos relatórios históricos mesmo que o preço tenha mudado depois.
export function esperadoTurno(t: Turno, products: Product[], useLivePrice = false): number {
  let total = 0;
  for (const p of products) {
    if (!p.saleable) continue;
    const it = t.items[p.id]; if (!it) continue;
    const v = vendeu(it); if (v == null) continue;
    const price = useLivePrice ? p.price : (t.precosSnapshot[p.id] ?? p.price);
    total += v * price;
  }
  return total;
}

export function realMaq(m: MaquininhaState, shift: ShiftKey): number {
  if (shift === "noite") {
    const a = (m.ate00 ?? m.display) - m.base;
    const b = m.apos00 ?? 0;
    return Math.max(0, a) + Math.max(0, b);
  }
  return Math.max(0, (m.display ?? 0) - m.base);
}

// Valor lançado na maquininha que é comparado com o do turno anterior (base): o "valor exibido" nos
// turnos do dia; na noite, o "até 00:00" (depois da meia-noite a maquininha zera, então o "após 00:00"
// começa do zero e não é comparado).
export function valorComparadoMaq(m: MaquininhaState, shift: ShiftKey): number {
  return shift === "noite" ? (m.ate00 ?? m.display ?? 0) : (m.display ?? 0);
}

// Nunca pode ficar menor que o valor do turno anterior (evita erro no fechamento)
export function maqAbaixoDaBase(m: MaquininhaState, shift: ShiftKey): boolean {
  return valorComparadoMaq(m, shift) < (m.base ?? 0);
}

export function arrecadadoTurno(t: Turno): number {
  const c = t.caixa;
  const maq1 = realMaq(c.maq1, t.shift);
  const maq2 = c.maq2Ativa ? realMaq(c.maq2, t.shift) : 0;
  // dinheiro = dinheiro final − dinheiro do caixa anterior (o que entrou de dinheiro no turno)
  // moedas = moedas final − moedas inicial (variação)
  // Podem ser negativos (ex.: moedas usadas de troco): antes eram travados em zero e a falta sumia.
  // + saídas do caixa: o dinheiro pago (ex.: limpeza da praça) foi vendido e saiu do caixa — não é falta
  const dinheiro = (c.dinheiroFinal || 0) - (c.caixaFimPrev || 0) + totalSaidas(t);
  const moedas   = (c.moedasFinal || 0) - (c.moedasInicial || 0);
  return dinheiro + moedas + (c.pix || 0) + (c.voucher || 0) + maq1 + maq2;
}

// Versão 71: total vendido no turno pelas formas de pagamento (é o mesmo valor do Arrecadado):
// dinheiro (final − caixa anterior + saídas pagas com o dinheiro), cartões (maquininhas), pix e moedas (variação)
export interface VendasDoTurno { dinheiro: number; saidas: number; cartoes: number; pix: number; moedas: number; total: number }
export function vendasDoTurno(t: Turno): VendasDoTurno {
  const c = t.caixa;
  const saidas = totalSaidas(t);
  const dinheiro = (c.dinheiroFinal || 0) - (c.caixaFimPrev || 0) + saidas;
  const cartoes = realMaq(c.maq1, t.shift) + (c.maq2Ativa ? realMaq(c.maq2, t.shift) : 0);
  const pix = (c.pix || 0) + (c.voucher || 0);
  const moedas = (c.moedasFinal || 0) - (c.moedasInicial || 0);
  return { dinheiro, saidas, cartoes, pix, moedas, total: dinheiro + cartoes + pix + moedas };
}

export interface ResumoPagamentos {
  dinheiro: number;
  moedas: number;
  pix: number;
  voucher: number;
  maq1Bruto: number;
  maq2Bruto: number;
  saidas: number; // dinheiro tirado do caixa nos turnos (despesas): já está somado em "dinheiro"
}

// Soma, por tipo de pagamento, tudo o que foi arrecadado nos turnos fechados dentro do período.
export function resumoPagamentos(historico: Turno[], from: string, to: string): ResumoPagamentos {
  const r: ResumoPagamentos = { dinheiro: 0, moedas: 0, pix: 0, voucher: 0, maq1Bruto: 0, maq2Bruto: 0, saidas: 0 };
  for (const t of historico) {
    if (t.date < from || t.date > to) continue;
    const c = t.caixa;
    r.dinheiro += (c.dinheiroFinal || 0) - (c.caixaFimPrev || 0) + totalSaidas(t);
    r.saidas   += totalSaidas(t);
    r.moedas   += (c.moedasFinal || 0) - (c.moedasInicial || 0);
    r.pix      += c.pix || 0;
    r.voucher  += c.voucher || 0;
    r.maq1Bruto += realMaq(c.maq1, t.shift);
    r.maq2Bruto += c.maq2Ativa ? realMaq(c.maq2, t.shift) : 0;
  }
  return r;
}

// Status do turno para exibição (Painel e Histórico usam exatamente a mesma regra):
// Arrecadado maior ou igual ao Esperado (com pequena tolerância) conta como "ok"; só é "falta"
// quando o arrecadado ficou realmente abaixo do esperado.
export function statusTurno(t: Turno, products: Product[]): "ok" | "falta" {
  const diff = arrecadadoTurno(t) - esperadoTurno(t, products);
  return diff > -0.5 ? "ok" : "falta";
}

/** Dinheiro que fica fisicamente no caixa após separar o malote */
export function dinheiroNoCaixa(c: Caixa): number {
  return Math.max(0, (c.dinheiroFinal || 0) - (c.dinheiroMalote || 0));
}

// --------- Context ---------

interface Ctx { state: State; dispatch: React.Dispatch<Action>; }
const StoreCtx = createContext<Ctx | null>(null);

// ============================================================================
// Retiradas de caixa, descontos por funcionário e configurações (Supabase)
// ============================================================================
const MIGRACAO_KEY = "barraca_migracao_banco_v19";

function retiradaFromRow(row: any): Retirada {
  return {
    id: row.id,
    date: row.date,
    valor: Number(row.valor),
    motivo: row.motivo,
    criadoEm: new Date(row.created_at).getTime(),
    origem: row.origem === "maq1" || row.origem === "maq2" ? row.origem : "dinheiro",
    tipo: row.tipo === "inclusao" ? "inclusao" : "retirada",
  };
}

function retiradaToRow(r: Retirada) {
  const base = { id: r.id, date: r.date, valor: r.valor, motivo: r.motivo, created_at: new Date(r.criadoEm).toISOString() };
  // A coluna "origem" só é enviada quando não é dinheiro — assim as retiradas de dinheiro continuam
  // funcionando mesmo antes de rodar o SQL que cria a coluna.
  const comOrigem = r.origem && r.origem !== "dinheiro" ? { ...base, origem: r.origem } : base;
  // Idem para "tipo": só vai quando é inclusão (precisa do adicionar_inclusao_dinheiro.sql)
  return ehInclusao(r) ? { ...comOrigem, tipo: "inclusao" } : comOrigem;
}

// Retirada é um lançamento único (não muda a cada tecla), então vai direto, sem atraso.
async function sincronizarRetirada(a: Action) {
  try {
    if (a.type === "ADD_RETIRADA") {
      const { error } = await supabase.from("retiradas").upsert(retiradaToRow(a.r), { onConflict: "id" });
      if (error) throw error;
    } else if (a.type === "REMOVE_RETIRADA") {
      const { error } = await supabase.from("retiradas").delete().eq("id", a.id);
      if (error) throw error;
    }
  } catch (e) {
    if (a.type === "ADD_RETIRADA" && ehInclusao(a.r) && ehColunaFaltando(e)) {
      alert("Para salvar inclusões de dinheiro no banco, rode o arquivo adicionar_inclusao_dinheiro.sql no SQL Editor do Supabase (até lá a inclusão vale só neste aparelho).");
    }
    throw e; // a fila decide: sem internet → reenvia; recusado pelo servidor → avisa na tela
  }
}

type DescontosMap = Record<string, Record<string, DescontoConfig>>;

function descontoToRow(username: string, productId: string, cfg: DescontoConfig) {
  return { employee_username: username, product_id: productId, percentual: cfg.percentual, limite: cfg.limite ?? null };
}

function descontosFromRows(rows: any[]): DescontosMap {
  const m: DescontosMap = {};
  for (const r of rows) {
    (m[r.employee_username] ??= {})[r.product_id] = {
      percentual: Number(r.percentual),
      limite: r.limite != null ? Number(r.limite) : undefined,
    };
  }
  return m;
}

function configToRow(c: ConfigGeral, t: TaxasMaquininha) {
  return {
    id: true,
    transporte_ida: c.transporteIda,
    transporte_volta: c.transporteVolta,
    refeicao: c.refeicao,
    taxa_maq1: t.maq1,
    taxa_maq2: t.maq2,
    // Os nomes só vão quando preenchidos — assim o app continua salvando mesmo antes de rodar o SQL
    // que cria as colunas nome_maq1 / nome_maq2.
    ...(t.nome1 != null ? { nome_maq1: t.nome1 } : {}),
    ...(t.nome2 != null ? { nome_maq2: t.nome2 } : {}),
  };
}

// Grava a configuração; se o banco ainda não tem as colunas dos nomes, grava sem eles.
async function gravarConfigRow(c: ConfigGeral, t: TaxasMaquininha) {
  const { error } = await supabase.from("config_geral").upsert(configToRow(c, t), { onConflict: "id" });
  if (!error) return null;
  if (t.nome1 != null || t.nome2 != null) {
    const { error: err2 } = await supabase
      .from("config_geral").upsert(configToRow(c, { ...t, nome1: undefined, nome2: undefined }), { onConflict: "id" });
    return err2;
  }
  return error;
}

// ---- Envio "em fila" e com pequeno atraso (para campos digitados: percentual, taxas, valores padrão) ----
// Cada chave tem a sua fila: as chamadas da mesma chave nunca se atropelam (a última sempre vence), e
// quem digita "30" não manda "3" e "30" como duas gravações soltas.
const pendentesSync = new Map<string, { timer: ReturnType<typeof setTimeout>; fn: () => Promise<void> }>();
const filasSync = new Map<string, Promise<void>>();

function enfileirarSync(chave: string, fn: () => Promise<void>) {
  const anterior = filasSync.get(chave) ?? Promise.resolve();
  filasSync.set(chave, anterior.catch(() => {}).then(fn));
}

function agendarSync(chave: string, fn: () => Promise<void>, atrasoMs = 400) {
  const existente = pendentesSync.get(chave);
  if (existente) clearTimeout(existente.timer);
  const timer = setTimeout(() => {
    pendentesSync.delete(chave);
    enfileirarSync(chave, fn);
  }, atrasoMs);
  pendentesSync.set(chave, { timer, fn });
}

function cancelarSyncPendente(chave: string) {
  const existente = pendentesSync.get(chave);
  if (existente) {
    clearTimeout(existente.timer);
    pendentesSync.delete(chave);
  }
}

// Se a aba for minimizada/fechada antes do atraso terminar, envia o que estiver pendente na hora.
function flushSyncPendentes() {
  for (const [chave, { timer, fn }] of Array.from(pendentesSync.entries())) {
    clearTimeout(timer);
    pendentesSync.delete(chave);
    enfileirarSync(chave, fn);
  }
}

// ---- Carregamento inicial (e subida única do que já existia só neste aparelho) ----
// "migrar" = primeira vez que este aparelho se conecta ao banco: o que foi lançado antes (e só existe
// aqui no navegador) sobe para o Supabase em vez de sumir da tela.
async function carregarRetiradas(
  dispatch: React.Dispatch<Action>, local: Partial<State>, migrar: boolean,
): Promise<boolean> {
  const { data, error } = await supabase
    .from("retiradas").select("*")
    .order("date", { ascending: false }).order("created_at", { ascending: false });
  if (error) {
    // eslint-disable-next-line no-console
    console.error("Não foi possível carregar as retiradas do Supabase:", error);
    return false;
  }
  const doBanco = (data ?? []).map(retiradaFromRow);
  // Retiradas/inclusões lançadas aqui que ainda esperam a internet continuam aparecendo
  const idsBanco = new Set(doBanco.map((r) => r.id));
  for (const p of pendentesDoTipo<Action>("retirada")) {
    if (p.type === "ADD_RETIRADA" && !idsBanco.has(p.r.id)) doBanco.push(p.r);
  }
  let soLocais: Retirada[] = [];
  let ok = true;
  if (migrar) {
    const ids = new Set(doBanco.map((r) => r.id));
    soLocais = (local.retiradas ?? []).filter((r) => !ids.has(r.id));
    if (soLocais.length > 0) {
      const { error: errUp } = await supabase.from("retiradas").upsert(soLocais.map(retiradaToRow), { onConflict: "id" });
      if (errUp) {
        ok = false;
        // eslint-disable-next-line no-console
        console.error("Não foi possível enviar as retiradas antigas para o Supabase:", errUp);
      }
    }
  }
  const todas = [...doBanco, ...soLocais].sort((a, b) => b.date.localeCompare(a.date) || b.criadoEm - a.criadoEm);
  dispatch({ type: "SET_RETIRADAS_FROM_DB", retiradas: todas });
  return ok;
}

async function carregarDescontos(
  dispatch: React.Dispatch<Action>, local: Partial<State>, migrar: boolean,
): Promise<boolean> {
  const { data, error } = await supabase.from("descontos_funcionario").select("*");
  if (error) {
    // eslint-disable-next-line no-console
    console.error("Não foi possível carregar os descontos do Supabase:", error);
    return false;
  }
  const merged = descontosFromRows(data ?? []);
  let ok = true;
  if (migrar) {
    for (const [username, produtos] of Object.entries(local.descontosPorFuncionario ?? {})) {
      for (const [productId, cfg] of Object.entries(produtos)) {
        if (merged[username]?.[productId]) continue; // o banco já tem esse — vale o do banco
        const { error: errUp } = await supabase
          .from("descontos_funcionario")
          .upsert(descontoToRow(username, productId, cfg), { onConflict: "employee_username,product_id" });
        if (errUp && errUp.code !== "23503") ok = false; // 23503 = funcionário/produto que não existe no banco
        if (errUp) {
          // eslint-disable-next-line no-console
          console.warn("Desconto antigo não enviado ao Supabase:", username, productId, errUp.message);
        }
        (merged[username] ??= {})[productId] = cfg;
      }
    }
  }
  dispatch({ type: "SET_DESCONTOS_FROM_DB", descontos: merged });
  return ok;
}

const configEhPadrao = (c: ConfigGeral, t: TaxasMaquininha) =>
  c.transporteIda === 0 && c.transporteVolta === 0 && c.refeicao === 15 && t.maq1 === 0 && t.maq2 === 0;

async function carregarConfig(
  dispatch: React.Dispatch<Action>, local: Partial<State>, migrar: boolean,
): Promise<boolean> {
  const { data, error } = await supabase.from("config_geral").select("*").limit(1);
  if (error) {
    // eslint-disable-next-line no-console
    console.error("Não foi possível carregar as configurações do Supabase:", error);
    return false;
  }
  const row = data?.[0];
  const doBanco = row
    ? {
        cfg: { transporteIda: Number(row.transporte_ida), transporteVolta: Number(row.transporte_volta), refeicao: Number(row.refeicao) },
        taxas: {
          maq1: Number(row.taxa_maq1), maq2: Number(row.taxa_maq2),
          nome1: row.nome_maq1 ?? undefined, nome2: row.nome_maq2 ?? undefined,
        },
      }
    : null;
  const localCfg = local.configGeral;
  const localTaxas = local.taxasMaquininha;
  const localTemValores = !!localCfg && !!localTaxas && !configEhPadrao(localCfg, localTaxas);

  // Banco ainda "zerado" (padrão) e este aparelho já tinha valores próprios: sobe os valores daqui.
  const subirLocal = migrar && localTemValores && (!doBanco || configEhPadrao(doBanco.cfg, doBanco.taxas));
  if (subirLocal && localCfg && localTaxas) {
    const errUp = await gravarConfigRow(localCfg, localTaxas);
    if (errUp) {
      // eslint-disable-next-line no-console
      console.error("Não foi possível enviar as configurações para o Supabase:", errUp);
      return false;
    }
    return true; // a tela já está com esses valores
  }
  if (doBanco) {
    dispatch({ type: "SET_CONFIG_FROM_DB", configGeral: doBanco.cfg, taxasMaquininha: doBanco.taxas });
  }
  return true;
}

// ---- Produtos (tabela "produtos"): preço, produtos cadastrados pelo dono, removidos e estoque ----
// Antes isso ficava só no navegador de cada aparelho: o preço trocado pelo dono não chegava ao tablet do
// funcionário. Agora o banco é a referência e todo aparelho carrega dele ao abrir (e ao voltar para o app).
const MIGRACAO_PRODUTOS_KEY = "barraca_migracao_produtos_v1";
const IDS_PADRAO = new Set(DEFAULT_PRODUCTS.map((p) => p.id));

function acharProduto(s: State, id: string): Product | undefined {
  return DEFAULT_PRODUCTS.find((p) => p.id === id) ?? s.bebidas.find((p) => p.id === id);
}

function produtoToRow(s: State, p: Product) {
  const idxPadrao = DEFAULT_PRODUCTS.findIndex((x) => x.id === p.id);
  return {
    id: p.id,
    nome: p.name,
    categoria: p.category,
    preco: s.precos[p.id] ?? p.price,
    saleable: p.saleable,
    free_for_employee: !!p.freeForEmployee,
    special: !!p.special,
    decimal_qty: !!p.decimal,
    ordem: idxPadrao >= 0 ? idxPadrao : 1000 + Math.max(0, s.bebidas.findIndex((x) => x.id === p.id)),
  };
}

function produtoFromRow(row: any): Product {
  return {
    id: row.id,
    name: row.nome,
    price: Number(row.preco) || 0,
    category: row.categoria,
    saleable: row.saleable !== false,
    freeForEmployee: !!row.free_for_employee || undefined,
    special: !!row.special || undefined,
    decimal: !!row.decimal_qty || undefined,
  };
}

// Erro de coluna inexistente (o SQL adicionar_estoque_produtos.sql ainda não foi rodado)
const ehColunaFaltando = (e: any) =>
  e?.code === "42703" || e?.code === "PGRST204" || /column/i.test(String(e?.message ?? ""));
let avisouSqlProdutos = false;
function avisarSqlProdutos() {
  if (avisouSqlProdutos) return;
  avisouSqlProdutos = true;
  // eslint-disable-next-line no-console
  console.warn("Banco sem as colunas de estoque/ativo em 'produtos': rode adicionar_estoque_produtos.sql no SQL Editor do Supabase.");
}

// Envia o produto inteiro (nome, categoria, preço...). Usado quando o dono cadastra ou troca o preço.
// Produto inteiro (nome, categoria, preço...): quando o dono cadastra ou troca o preço. A linha é montada
// na hora do lançamento e vai para a fila (se estiver sem internet, é enviada depois).
function enviarPrecoProduto(s: State, id: string) {
  const p = acharProduto(s, id);
  if (!p) return;
  enviar("produto", produtoToRow(s, p), { chave: `produto:${id}` });
}

async function gravarProdutoRow(row: ReturnType<typeof produtoToRow>) {
  try {
    const { error } = await supabase.from("produtos").upsert(row, { onConflict: "id" });
    if (error) throw error;
  } catch (e) {
    throw e; // a fila decide: sem internet → reenvia; recusado pelo servidor → avisa na tela
  }
}

// Envia só o estoque (não mexe no preço — um aparelho desatualizado nunca desfaz o preço do dono)
function enviarEstoqueProduto(s: State, id: string) {
  enviar("estoque", { id, estoque_qtd: s.estoqueQtd[id] ?? null, estoque_minimo: s.estoqueMinimo[id] ?? null }, { chave: `estoque:${id}` });
}

async function gravarEstoqueProduto(d: { id: string; estoque_qtd: number | null; estoque_minimo: number | null }) {
  try {
    const { error } = await supabase
      .from("produtos")
      .update({ estoque_qtd: d.estoque_qtd, estoque_minimo: d.estoque_minimo })
      .eq("id", d.id);
    if (error) throw error;
  } catch (e) {
    if (ehColunaFaltando(e)) return avisarSqlProdutos();
    throw e; // a fila decide: sem internet → reenvia; recusado pelo servidor → avisa na tela
  }
}

async function removerProdutoSupabase(id: string) {
  try {
    const { error } = await supabase.from("produtos").update({ ativo: false }).eq("id", id);
    if (error) throw error;
  } catch (e) {
    if (ehColunaFaltando(e)) {
      avisarSqlProdutos();
      alert("Para remover produtos em todos os aparelhos, rode o arquivo adicionar_estoque_produtos.sql no SQL Editor do Supabase (até lá a remoção vale só neste aparelho).");
      return;
    }
    throw e; // a fila decide: sem internet → reenvia; recusado pelo servidor → avisa na tela
  }
}

async function carregarProdutos(
  dispatch: React.Dispatch<Action>, local: Partial<State>, migrar: boolean, antesDeAplicar?: () => void,
): Promise<boolean> {
  const { data, error } = await supabase.from("produtos").select("*");
  if (error) {
    // eslint-disable-next-line no-console
    console.error("Não foi possível carregar os produtos do Supabase:", error);
    return false;
  }
  const rows = data ?? [];
  const temColunaAtivo = rows.some((r: any) => "ativo" in r);
  const precos: Record<string, number> = {};
  const estoqueQtd: Record<string, number> = {};
  const estoqueMinimo: Record<string, number> = {};
  const bebidas: Product[] = [];
  const removedProductIds: string[] = [];
  const ordenadas = [...rows].sort((a: any, b: any) => (a.ordem ?? 0) - (b.ordem ?? 0));
  for (const r of ordenadas) {
    if (r.preco != null) precos[r.id] = Number(r.preco);
    if (r.estoque_qtd != null) estoqueQtd[r.id] = Number(r.estoque_qtd);
    if (r.estoque_minimo != null) estoqueMinimo[r.id] = Number(r.estoque_minimo);
    if (r.ativo === false) removedProductIds.push(r.id);
    if (!IDS_PADRAO.has(r.id)) bebidas.push(produtoFromRow(r));
  }

  let ok = true;
  if (migrar) {
    // Primeira vez deste aparelho com produtos no banco: o que só existia aqui sobe para o banco.
    // Preço: só sobe se foi trocado neste aparelho e o banco ainda está com o preço original.
    const idsDb = new Set(rows.map((r: any) => r.id));
    const localState = { ...local, precos: local.precos ?? {}, bebidas: local.bebidas ?? [] } as State;
    const subir: any[] = [];
    for (const p of DEFAULT_PRODUCTS) {
      const lp = localState.precos[p.id];
      const dbp = precos[p.id];
      if (lp != null && lp !== p.price && (dbp == null || dbp === p.price)) {
        subir.push(produtoToRow(localState, p));
        precos[p.id] = lp;
      }
    }
    for (const b of localState.bebidas) {
      if (!idsDb.has(b.id)) subir.push(produtoToRow(localState, b));
    }
    if (subir.length > 0) {
      const { error: errUp } = await supabase.from("produtos").upsert(subir, { onConflict: "id" });
      if (errUp) {
        ok = false;
        // eslint-disable-next-line no-console
        console.error("Não foi possível enviar os produtos deste aparelho para o Supabase:", errUp);
      }
    }
    if (temColunaAtivo) {
      for (const id of local.removedProductIds ?? []) {
        if (removedProductIds.includes(id)) continue;
        const { error: errRm } = await supabase.from("produtos").update({ ativo: false }).eq("id", id);
        if (errRm) ok = false;
      }
    }
  }

  antesDeAplicar?.();
  dispatch({
    type: "SET_PRODUTOS_FROM_DB",
    precos, bebidas, estoqueQtd, estoqueMinimo,
    removedProductIds: temColunaAtivo ? removedProductIds : undefined,
  });
  return ok;
}

// ---- Ajustes semanais da folha (tabela "folha_ajustes", criada pelo folha_semanal.sql) ----
const tabelaFaltando = (e: any) =>
  e?.code === "42P01" || e?.code === "PGRST205" || /relation .* does not exist|Could not find the table/i.test(String(e?.message ?? ""));
let avisouSqlFolha = false;

async function carregarAjustesFolha(dispatch: React.Dispatch<Action>) {
  const { data, error } = await supabase.from("folha_ajustes").select("*");
  if (error) {
    // eslint-disable-next-line no-console
    if (!tabelaFaltando(error)) console.error("Não foi possível carregar os ajustes da folha do Supabase:", error);
    return;
  }
  const ajustes: Record<string, AjusteFolha> = {};
  for (const r of data ?? []) {
    ajustes[`${r.employee_username}|${String(r.semana_inicio).slice(0, 10)}`] = {
      adicional: Number(r.adicional) || 0,
      desconto: Number(r.desconto) || 0,
      observacao: r.observacao ?? undefined,
    };
  }
  dispatch({ type: "SET_AJUSTES_FOLHA_FROM_DB", ajustes });
}

let avisouSqlExtras = false;
const avisarSqlExtras = () => {
  if (avisouSqlExtras) return;
  avisouSqlExtras = true;
  alert("Para salvar os pagamentos extras e os preços de fornecedor da folha no banco, rode o arquivo folha_extras.sql no SQL Editor do Supabase (até lá eles valem só neste aparelho).");
};

async function carregarItensSemana(dispatch: React.Dispatch<Action>, manterIds: string[] = []) {
  const { data, error } = await supabase.from("folha_semana_itens").select("*");
  if (error) {
    // eslint-disable-next-line no-console
    if (!tabelaFaltando(error)) console.error("Não foi possível carregar os itens da folha do Supabase:", error);
    return;
  }
  const itens: ItemSemana[] = (data ?? []).map((r: any) => ({
    id: r.id, semana: String(r.semana_inicio).slice(0, 10), tipo: r.tipo === "fornecedor" ? "fornecedor" : "extra",
    descricao: r.descricao ?? undefined, productId: r.product_id ?? undefined, valor: Number(r.valor) || 0,
  }));
  dispatch({ type: "SET_ITENS_SEMANA_FROM_DB", itens, manterIds });
}

async function gravarItemSemana(row: Record<string, unknown>) {
  try {
    const { error } = await supabase.from("folha_semana_itens").upsert(row, { onConflict: "id" });
    if (error) throw error;
  } catch (e) {
    if (tabelaFaltando(e)) { avisarSqlExtras(); return; }
    throw e;
  }
}

async function removerItemSemana(id: string) {
  try {
    const { error } = await supabase.from("folha_semana_itens").delete().eq("id", id);
    if (error) throw error;
  } catch (e) {
    if (tabelaFaltando(e)) return;
    throw e;
  }
}

function enviarAjusteFolha(s: State, username: string, semana: string) {
  const a = s.ajustesFolha[`${username}|${semana}`];
  if (!a) return;
  enviar("ajusteFolha", {
    employee_username: username, semana_inicio: semana,
    adicional: a.adicional || 0, desconto: a.desconto || 0, observacao: a.observacao?.trim() || null,
  }, { chave: `ajuste:${username}|${semana}` });
}

async function gravarAjusteFolha(row: Record<string, unknown>) {
  try {
    const { error } = await supabase.from("folha_ajustes").upsert(row, { onConflict: "employee_username,semana_inicio" });
    if (error) throw error;
  } catch (e) {
    if (tabelaFaltando(e)) {
      if (!avisouSqlFolha) {
        avisouSqlFolha = true;
        alert("Para salvar o adicional/desconto da semana no banco, rode o arquivo folha_semanal.sql no SQL Editor do Supabase (até lá ele vale só neste aparelho).");
      }
      return;
    }
    throw e; // a fila decide: sem internet → reenvia; recusado pelo servidor → avisa na tela
  }
}

const somarDiasISO = (iso: string, n: number) => {
  const d = new Date(iso + "T00:00:00"); d.setDate(d.getDate() + n);
  const p2 = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
};

// Pontos (com o consumo) a partir de uma data (ou todos). undefined = não deu para consultar.
async function buscarPontos(desde?: string): Promise<Ponto[] | undefined> {
  const { data: pontoRows, error } = await buscarTodos(() => {
    let q = supabase.from("pontos").select("*");
    if (desde) q = q.gte("date", desde);
    return q.order("date", { ascending: false }).order("id");
  });
  if (error) {
    // eslint-disable-next-line no-console
    console.error("Não foi possível carregar os pontos do Supabase:", error);
    return undefined;
  }
  if (pontoRows.length === 0) return [];
  const consumoRows = await buscarEmLotes("ponto_consumo", "ponto_id", pontoRows.map((r: any) => r.id));
  const consumoByPonto: Record<string, PontoConsumoItem[]> = {};
  for (const cr of consumoRows ?? []) (consumoByPonto[cr.ponto_id] ??= []).push({ productId: cr.product_id, qty: cr.qty });
  return pontoRows.map((row: any) => pontoFromRow(row, consumoByPonto[row.id] ?? []));
}

// Turnos fechados (com os produtos) a partir de uma data (ou todos). Lança o erro para quem chamar.
async function buscarHistorico(desde?: string): Promise<Turno[]> {
  const { data: histRows, error } = await buscarTodos(() => {
    let q = supabase.from("turnos").select("*").not("closed_at", "is", null);
    if (desde) q = q.gte("date", desde);
    return q.order("date", { ascending: false }).order("id");
  });
  if (error) throw error;
  if (histRows.length === 0) return [];
  const allItemRows = await buscarEmLotes("turno_itens", "turno_id", histRows.map((r: any) => r.id));
  const itemsByTurno: Record<string, Record<string, ShiftItem>> = {};
  for (const ir of allItemRows ?? []) (itemsByTurno[ir.turno_id] ??= {})[ir.product_id] = shiftItemFromRow(ir);
  return anexarSaidas(histRows.map((row: any) => turnoFromRow(row, itemsByTurno[row.id] ?? {})));
}

// ---- Saídas do caixa (turno_saidas) e lista de despesas (despesas_caixa) ----
let avisouSqlSaidas = false;
const avisarSqlSaidas = () => {
  if (avisouSqlSaidas) return;
  avisouSqlSaidas = true;
  alert("Para salvar as saídas do caixa no banco, rode o arquivo saidas_caixa.sql no SQL Editor do Supabase (até lá elas valem só neste aparelho).");
};
const saidaFromRow = (r: any): SaidaCaixa => ({
  id: r.id, turnoId: r.turno_id, despesaId: r.despesa_id ?? undefined, nome: r.nome, valor: Number(r.valor) || 0,
  por: r.lancado_por ?? "", criadoEm: new Date(r.created_at).getTime(),
});
const saidaToRow = (x: SaidaCaixa) => ({
  id: x.id, turno_id: x.turnoId, despesa_id: x.despesaId ?? null, nome: x.nome, valor: x.valor,
  lancado_por: x.por, created_at: new Date(x.criadoEm).toISOString(),
});

// Busca as saídas dos turnos no banco e anexa a cada um (com as lançadas aqui que ainda esperam a internet).
// Banco sem a tabela (SQL ainda não rodado) ou sem internet: mantém as saídas que o turno já tinha.
async function anexarSaidas<T extends Turno | null>(turnos: T[]): Promise<T[]> {
  const ids = turnos.filter(Boolean).map((t) => (t as Turno).id);
  if (ids.length === 0) return turnos;
  const porTurno: Record<string, SaidaCaixa[]> = {};
  for (let i = 0; i < ids.length; i += 50) {
    const { data, error } = await supabase.from("turno_saidas").select("*").in("turno_id", ids.slice(i, i + 50));
    if (error) {
      // eslint-disable-next-line no-console
      if (!tabelaFaltando(error)) console.error("Não foi possível carregar as saídas do caixa:", error);
      return turnos;
    }
    for (const r of data ?? []) (porTurno[r.turno_id] ??= []).push(saidaFromRow(r));
  }
  for (const p of pendentesDoTipo<Action>("saida")) {
    if (p.type === "ADD_SAIDA") {
      const l = (porTurno[p.saida.turnoId] ??= []);
      if (!l.some((x) => x.id === p.saida.id)) l.push(p.saida);
    } else if (p.type === "REMOVE_SAIDA" && porTurno[p.turnoId]) {
      porTurno[p.turnoId] = porTurno[p.turnoId].filter((x) => x.id !== p.id);
    }
  }
  return turnos.map((t) => (t ? { ...t, saidas: (porTurno[t.id] ?? []).sort((a, b) => a.criadoEm - b.criadoEm) } : t));
}

async function sincronizarSaida(a: Action) {
  try {
    if (a.type === "ADD_SAIDA") {
      const { error } = await supabase.from("turno_saidas").upsert(saidaToRow(a.saida), { onConflict: "id" });
      if (error) throw error;
    } else if (a.type === "REMOVE_SAIDA") {
      const { error } = await supabase.from("turno_saidas").delete().eq("id", a.id);
      if (error) throw error;
    }
  } catch (e) {
    if (tabelaFaltando(e)) { avisarSqlSaidas(); return; }
    throw e;
  }
}

async function sincronizarDespesa(a: Action) {
  try {
    if (a.type === "SALVAR_DESPESA") {
      const { error } = await supabase.from("despesas_caixa")
        .upsert({ id: a.d.id, nome: a.d.nome, valor: a.d.valor, ordem: a.d.ordem }, { onConflict: "id" });
      if (error) throw error;
    } else if (a.type === "REMOVE_DESPESA") {
      const { error } = await supabase.from("despesas_caixa").delete().eq("id", a.id);
      if (error) throw error;
    }
  } catch (e) {
    if (tabelaFaltando(e)) { avisarSqlSaidas(); return; }
    throw e;
  }
}

async function carregarDespesas(dispatch: React.Dispatch<Action>) {
  if (pendentesDoTipo("despesa").length > 0) return; // não desfaz o que foi mudado aqui e ainda não foi
  const { data, error } = await supabase.from("despesas_caixa").select("*");
  if (error) {
    // eslint-disable-next-line no-console
    if (!tabelaFaltando(error)) console.error("Não foi possível carregar a lista de saídas do caixa:", error);
    return;
  }
  const despesas: DespesaCaixa[] = (data ?? [])
    .map((r: any) => ({ id: r.id, nome: r.nome, valor: Number(r.valor) || 0, ordem: Number(r.ordem) || 0 }))
    .sort((x, y) => x.ordem - y.ordem || x.nome.localeCompare(y.nome));
  dispatch({ type: "SET_DESPESAS_FROM_DB", despesas });
}

// Fechamentos dos últimos dias direto do banco (para abrir o turno com a sobra certa do anterior).
// undefined = não deu para consultar.
export async function buscarHistoricoRecente(dias = 7): Promise<{ desde: string; historico: Turno[] } | undefined> {
  const desde = somarDiasISO(todayISO(), -dias);
  try { return { desde, historico: await buscarHistorico(desde) }; } catch { return undefined; }
}

// Turno em andamento no banco (com os produtos). undefined = não deu para consultar (sem internet).
// O sistema (banco) já tem este turno FECHADO? undefined = não deu para consultar (sem internet).
export async function turnoFechadoNoBanco(id: string): Promise<boolean | undefined> {
  const { data, error } = await supabase.from("turnos").select("closed_at").eq("id", id).limit(1);
  if (error) return undefined;
  return !!data?.[0]?.closed_at;
}

// ---- Turno antigo aberto por engano (ex.: reaberto por um envio velho de um celular) ----
const ORDEM_PER: Record<string, number> = { manha: 0, tarde: 1, noite: 2 };
const chaveTurno = (t: { date: string; shift: string }) => `${t.date}#${ORDEM_PER[t.shift] ?? 9}`;

export interface TurnoAbertoPorEngano { turno: Turno; seguinte?: Turno; fecharEm: number; sobras: Record<string, number> }

// Todos os turnos ABERTOS no banco. Um deles está "aberto por engano" quando já existe um turno depois dele
// FECHADO, ou quando há outro turno aberto mais novo. Para restaurar: fecha com um horário antes da abertura do
// turno seguinte (a herança continua vindo do turno certo) e as sobras voltam a ser as entradas do turno seguinte.
// undefined = não deu para consultar.
export async function buscarTurnosAbertosPorEngano(historico: Turno[]): Promise<TurnoAbertoPorEngano[] | undefined> {
  const { data, error } = await supabase.from("turnos").select("*").is("closed_at", null);
  if (error) return undefined;
  const abertos = (data ?? []).map((r: any) => turnoFromRow(r, {}));
  const out: TurnoAbertoPorEngano[] = [];
  for (const t of abertos) {
    const fechadosDepois = historico.filter((h) => h.closedAt && h.id !== t.id && chaveTurno(h) > chaveTurno(t))
      .sort((a, b) => chaveTurno(a).localeCompare(chaveTurno(b)));
    const abertoMaisNovo = abertos.some((o) => o.id !== t.id && chaveTurno(o) > chaveTurno(t));
    if (fechadosDepois.length === 0 && !abertoMaisNovo) continue;
    const { data: itens, error: errI } = await supabase.from("turno_itens").select("*").eq("turno_id", t.id);
    if (errI) return undefined;
    const items: Record<string, ShiftItem> = {};
    for (const ir of itens ?? []) items[ir.product_id] = shiftItemFromRow(ir);
    const seguinte = fechadosDepois[0];
    const proximoAberto = abertos.filter((o) => o.id !== t.id && chaveTurno(o) > chaveTurno(t)).sort((a, b) => chaveTurno(a).localeCompare(chaveTurno(b)))[0];
    const refs = [seguinte, proximoAberto].filter(Boolean) as Turno[];
    const abreDepois = refs.length ? Math.min(...refs.map((r) => r.createdAt)) : t.createdAt + 12 * 3600000;
    const sobras: Record<string, number> = {};
    if (seguinte) for (const [pid, it] of Object.entries(seguinte.items)) if (items[pid] && it.entrada != null) sobras[pid] = it.entrada;
    out.push({ turno: { ...t, items }, seguinte, fecharEm: Math.max(t.createdAt + 60000, abreDepois - 60000), sobras });
  }
  return out.sort((a, b) => chaveTurno(a.turno).localeCompare(chaveTurno(b.turno)));
}

// Restaura o fechamento de um turno aberto por engano (só dono/administrador). O caixa não muda.
export async function restaurarFechamento(r: TurnoAbertoPorEngano): Promise<string | null> {
  try {
    const { error } = await supabase.from("turnos").update({ closed_at: new Date(r.fecharEm).toISOString() }).eq("id", r.turno.id);
    if (error) throw error;
    for (const [pid, sobra] of Object.entries(r.sobras)) {
      const { error: e2 } = await supabase.from("turno_itens").update({ sobra }).eq("turno_id", r.turno.id).eq("product_id", pid);
      if (e2) throw e2;
    }
    descartarPendentes([`turno:${r.turno.id}`]);
    return null;
  } catch (e: any) {
    return String(e?.message ?? e);
  }
}

export async function buscarHistoricoDesde(desde: string): Promise<Turno[] | undefined> {
  try { return await buscarHistorico(desde); } catch { return undefined; }
}

export async function buscarTurnoAberto(): Promise<Turno | null | undefined> {
  const { data, error } = await supabase.from("turnos").select("*").is("closed_at", null)
    .order("created_at", { ascending: false }).limit(1);
  if (error) return undefined;
  if (!data || data.length === 0) return null;
  const row = data[0];
  const { data: itemRows, error: errItens } = await supabase.from("turno_itens").select("*").eq("turno_id", row.id);
  if (errItens) return undefined;
  const items: Record<string, ShiftItem> = {};
  for (const ir of itemRows ?? []) items[ir.product_id] = shiftItemFromRow(ir);
  return (await anexarSaidas([turnoFromRow(row, items)]))[0];
}

// ---- Fila de envio: o que cada tipo de lançamento faz no Supabase (ver lib/fila.ts) ----
// Turno: vai a foto completa do turno; uma nova foto do mesmo turno substitui a que estava esperando.
// Envio pendente antigo (versões anteriores) guardava só o turno: vale como "todos os produtos"
type EnvioTurno = { turno: Turno; itens: ItensAlterados };
const comoEnvioTurno = (d: any): EnvioTurno => (d && d.turno ? d : { turno: d as Turno, itens: "todos" });
const enviarTurno = (t: Turno, itens: ItensAlterados = "todos") =>
  enviar("turno", { turno: t, itens }, {
    chave: `turno:${t.id}`,
    mesclar: (ant, novo: EnvioTurno) => ({ turno: novo.turno, itens: unirItensAlterados(comoEnvioTurno(ant).itens, novo.itens) }),
  });
const enviarExclusaoTurno = (id: string) => enviar("turnoExcluir", id, { chave: `turno-excluir:${id}`, cancelar: [`turno:${id}`] });

async function gravarDesconto(row: ReturnType<typeof descontoToRow>) {
  const { error } = await supabase.from("descontos_funcionario").upsert(row, { onConflict: "employee_username,product_id" });
  if (error) throw error;
}
async function removerDesconto(d: { username: string; productId: string }) {
  const { error } = await supabase.from("descontos_funcionario").delete().eq("employee_username", d.username).eq("product_id", d.productId);
  if (error) throw error;
}
async function gravarConfig(d: { cfg: ConfigGeral; taxas: TaxasMaquininha }) {
  const error = await gravarConfigRow(d.cfg, d.taxas);
  if (error) throw error;
}

registrarExecutor("turno", (d: any) => { const e = comoEnvioTurno(d); return sincronizarTurnoCompleto(e.turno, e.itens); });
registrarExecutor("turnoExcluir", (id: string) => excluirTurnoSupabase(id));
registrarExecutor("funcionario", (a: Action) => sincronizarFuncionario(a));
registrarExecutor("ponto", (a: Action) => sincronizarPonto(a));
registrarExecutor("retirada", (a: Action) => sincronizarRetirada(a));
registrarExecutor("produto", gravarProdutoRow);
registrarExecutor("estoque", gravarEstoqueProduto);
registrarExecutor("produtoRemover", (id: string) => removerProdutoSupabase(id));
registrarExecutor("desconto", gravarDesconto);
registrarExecutor("descontoRemover", removerDesconto);
registrarExecutor("config", gravarConfig);
registrarExecutor("ajusteFolha", gravarAjusteFolha);
registrarExecutor("itemSemana", gravarItemSemana);
registrarExecutor("itemSemanaRemover", removerItemSemana);
registrarExecutor("saida", (a: Action) => sincronizarSaida(a));
registrarExecutor("despesa", (a: Action) => sincronizarDespesa(a));

const raw0 = (salvo: Partial<State>): State | null =>
  Object.keys(salvo).length > 0 ? { ...initialState(), ...salvo } : null;

export function StoreProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, undefined, initialState);
  // Sempre aponta para o estado mais recente — usado nos envios com atraso (leem o valor na hora de enviar)
  const stateRef = useRef(state);
  stateRef.current = state;

  // Regras de envio dos turnos: só o que a pessoa mexeu NESTE aparelho vai para o banco. Antes, ao abrir o
  // app, o histórico guardado no navegador era reenviado inteiro — um tablet desatualizado desfazia as
  // correções do dono e trazia de volta fechamentos que ele tinha excluído.
  const turnosCarregadosRef = useRef(false); // terminou a 1ª leitura dos turnos no banco
  const turnoSujoRef = useRef(false);        // turno em andamento foi alterado aqui e precisa ser enviado
  const histPendentesRef = useRef(new Set<string>()); // fechamentos (fechados/corrigidos aqui) a enviar
  // Estoque (quantidade e alerta): só é enviado depois de uma ação feita aqui, nunca por um carregamento
  const estoqueSujoRef = useRef(false);
  const estoqueBaseRef = useRef({ q: state.estoqueQtd, m: state.estoqueMinimo });

  useEffect(() => {
    // 1) Carrega o que está guardado no navegador (aparece na hora, mesmo sem internet)
    let localSalvo: Partial<State> = {};
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) localSalvo = JSON.parse(raw);
    } catch {}
    dispatch({ type: "HYDRATE", state: raw0(localSalvo) });

    // Antes de ler o banco, envia o que ficou guardado neste aparelho sem internet — assim o que vier
    // do banco já inclui esses lançamentos.
    const filaEnviada = processar();

    // 2) Carrega os funcionários do Supabase — a partir de agora, a lista de funcionários
    // (cadastro, senha, taxa por hora, etc.) mora no banco, não mais só no navegador.
    (async () => {
      await filaEnviada;
      let { data, error } = await supabase.from("funcionarios").select("*").order("created_at");
      if (error?.code === "42501") {
        // Depois do seguranca_login.sql a coluna de senha não pode ser lida: busca as demais
        ({ data, error } = await supabase.from("funcionarios").select(`${COLUNAS_FUNCIONARIO},excluido`).order("created_at"));
        // Banco ainda sem a coluna "excluido" (excluir_funcionario.sql não rodado)
        if (error && error.code !== "42501" && /excluido/.test(String(error.message ?? ""))) {
          ({ data, error } = await supabase.from("funcionarios").select(COLUNAS_FUNCIONARIO).order("created_at"));
        }
      }
      if (error) {
        // eslint-disable-next-line no-console
        console.error("Não foi possível carregar os funcionários do Supabase:", error);
        return;
      }
      dispatch({ type: "SET_FUNCIONARIOS", funcionarios: (data ?? []).map(funcionarioFromRow) });
    })();

    // 3) Carrega o turno em andamento (se houver) e o histórico de turnos fechados do Supabase.
    // Se der erro de conexão, mantém o que está no aparelho (não apaga nada nem sobrescreve o banco).
    (async () => {
      await filaEnviada;
      try {
        const { data: ativoRows, error: errAtivo } = await supabase
          .from("turnos").select("*").is("closed_at", null)
          .order("created_at", { ascending: false }).limit(1);
        if (errAtivo) throw errAtivo;
        let turnoAtivo: Turno | null = null;
        if (ativoRows && ativoRows.length > 0) {
          const row = ativoRows[0];
          const { data: itemRows, error: errItens } = await supabase.from("turno_itens").select("*").eq("turno_id", row.id);
          if (errItens) throw errItens;
          const items: Record<string, ShiftItem> = {};
          for (const ir of itemRows ?? []) items[ir.product_id] = shiftItemFromRow(ir);
          turnoAtivo = (await anexarSaidas([turnoFromRow(row, items)]))[0];
        }

        let historico = await buscarHistorico();

        // Turnos ainda esperando a internet neste aparelho: a versão daqui vale (é a mais nova)
        const excluidosAqui = new Set(pendentesDoTipo<string>("turnoExcluir"));
        historico = historico.filter((t) => !excluidosAqui.has(t.id));
        if (turnoAtivo && excluidosAqui.has(turnoAtivo.id)) turnoAtivo = null;
        for (const t of pendentesDoTipo<any>("turno").map((d) => comoEnvioTurno(d).turno)) {
          if (t.closedAt) {
            historico = [t, ...historico.filter((h) => h.id !== t.id)];
            if (turnoAtivo?.id === t.id) turnoAtivo = null;
          } else if (historico.some((h) => h.id === t.id && h.closedAt)) {
            // Já está FECHADO no sistema: é uma foto velha parada neste celular — descarta (não reabre)
            descartarPendentes([`turno:${t.id}`]);
          } else if (!turnoAtivo || turnoAtivo.id === t.id) {
            turnoAtivo = t;
          }
        }

        // O que veio do banco substitui o que estava no aparelho; nada disso é reenviado.
        turnoSujoRef.current = false;
        itensAlteradosRef.current = {};
        estoqueSujoRef.current = false;
        dispatch({ type: "SET_TURNOS_FROM_DB", turnoAtivo, historico });
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error("Não foi possível carregar os turnos do Supabase (usando os dados deste aparelho):", e);
      } finally {
        turnosCarregadosRef.current = true;
      }
    })();

    // 4) Carrega os registros de ponto (e o consumo de cada um) do Supabase
    (async () => {
      await filaEnviada;
      const pontos = await buscarPontos();
      if (pontos === undefined) return;
      dispatch({ type: "SET_PONTOS_FROM_DB", pontos });
    })();

    // 5) Retiradas de caixa, descontos por funcionário e configurações (valores padrão + taxas das maquininhas)
    (async () => {
      await filaEnviada;
      let migrar = false;
      try { migrar = localStorage.getItem(MIGRACAO_KEY) !== "1"; } catch {}
      const resultados = await Promise.all([
        carregarRetiradas(dispatch, localSalvo, migrar),
        carregarDescontos(dispatch, localSalvo, migrar),
        carregarConfig(dispatch, localSalvo, migrar),
      ]);
      if (migrar && resultados.every(Boolean)) {
        try { localStorage.setItem(MIGRACAO_KEY, "1"); } catch {}
      }
    })();

    // 7) Adicional/desconto de cada semana (fechamento semanal da folha)
    void filaEnviada.then(() => carregarAjustesFolha(dispatch));
    void filaEnviada.then(() => carregarItensSemana(dispatch, pendentesDoTipo<any>("itemSemana").map((r) => r.id)));
    void filaEnviada.then(() => carregarDespesas(dispatch));

    // 6) Produtos: preços, produtos cadastrados pelo dono, removidos e estoque
    (async () => {
      await filaEnviada;
      let migrar = false;
      try { migrar = localStorage.getItem(MIGRACAO_PRODUTOS_KEY) !== "1"; } catch {}
      const ok = await carregarProdutos(dispatch, localSalvo, migrar, () => { estoqueSujoRef.current = false; });
      if (migrar && ok) {
        try { localStorage.setItem(MIGRACAO_PRODUTOS_KEY, "1"); } catch {}
      }
    })();
  }, []);

  // Sincroniza o turno em andamento com o Supabase quando ele é alterado neste aparelho (chegada, sobra,
  // caixa, abertura, correção...). Espera meio segundo após a última mudança antes de enviar — o bastante
  // para não mandar uma chamada a cada tecla, mas rápido o suficiente para não se perder se a aba fechar.
  const turnoAtivoAnteriorRef = useRef<Turno | null>(null);
  const turnoSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelarSincronizacaoTurno = () => {
    if (turnoSyncTimerRef.current) {
      clearTimeout(turnoSyncTimerRef.current);
      turnoSyncTimerRef.current = null;
    }
  };

  // Produtos/campos do turno em andamento alterados aqui e ainda não enviados
  const itensAlteradosRef = useRef<ItensAlterados>({});
  const histItensRef = useRef(new Map<string, ItensAlterados>()); // idem, para fechamentos/correções
  const pegarAlterados = (): ItensAlterados => {
    const v = itensAlteradosRef.current;
    itensAlteradosRef.current = {};
    return v;
  };
  const marcarAlterado = (productId: string, campos: string[]) => {
    itensAlteradosRef.current = unirItensAlterados(itensAlteradosRef.current, { [productId]: campos });
  };

  const flushSincronizacaoTurno = () => {
    if (turnoSyncTimerRef.current) {
      cancelarSincronizacaoTurno();
      if (turnoAtivoAnteriorRef.current) enviarTurno(turnoAtivoAnteriorRef.current, pegarAlterados());
    }
  };

  useEffect(() => {
    turnoAtivoAnteriorRef.current = state.turnoAtivo;
    // Mudança que veio do carregamento (navegador ou banco) não é reenviada. Alterações feitas antes do
    // banco responder ficam esperando: o que vier do banco vale.
    if (!state.turnoAtivo || !turnoSujoRef.current || !turnosCarregadosRef.current) return;
    turnoSujoRef.current = false;
    const turno = state.turnoAtivo;
    cancelarSincronizacaoTurno();
    turnoSyncTimerRef.current = setTimeout(() => {
      turnoSyncTimerRef.current = null;
      enviarTurno(turno, pegarAlterados());
    }, 500);
  }, [state.turnoAtivo]);

  // Atualiza o turno em andamento com o que está no banco (lançado por outro aparelho), mas só quando
  // não há nada deste aparelho esperando para ser enviado — assim nunca desfaz o que foi digitado aqui.
  const temAlteracaoLocalDoTurno = () =>
    !!turnoSyncTimerRef.current || turnoSujoRef.current || pendentesDoTipo("turno").length > 0 ||
    (itensAlteradosRef.current === "todos" || Object.keys(itensAlteradosRef.current).length > 0);
  const atualizarTurnoAberto = async () => {
    if (!turnosCarregadosRef.current) return;
    // Turno aberto neste celular que no sistema já foi FECHADO (em outro aparelho, ou um turno antigo que ficou
    // preso aqui): sai da tela e os envios dele são descartados — não pode reabrir nem receber lançamentos
    const local = stateRef.current.turnoAtivo;
    if (local) {
      const fechado = await turnoFechadoNoBanco(local.id);
      if (fechado === true && stateRef.current.turnoAtivo?.id === local.id) {
        descartarPendentes([`turno:${local.id}`]);
        cancelarSincronizacaoTurno();
        turnoSujoRef.current = false;
        itensAlteradosRef.current = {};
        const doBanco = await buscarTurnoAberto();
        dispatch({ type: "SET_TURNO_ATIVO_FROM_DB", turnoAtivo: doBanco ?? null });
        const recente = await buscarHistoricoRecente();
        if (recente) dispatch({ type: "ATUALIZAR_HISTORICO_RECENTE", desde: recente.desde, historico: recente.historico });
        return;
      }
    }
    if (temAlteracaoLocalDoTurno()) return;
    const doBanco = await buscarTurnoAberto();
    if (doBanco === undefined || temAlteracaoLocalDoTurno()) return; // sem internet, ou digitou nesse meio-tempo
    const atual = stateRef.current.turnoAtivo;
    if (!doBanco && !atual) return;
    if (doBanco && atual && JSON.stringify(doBanco) === JSON.stringify({ ...atual, fechadoPor: doBanco.fechadoPor })) return;
    dispatch({ type: "SET_TURNO_ATIVO_FROM_DB", turnoAtivo: doBanco });
  };

  // Pontos, consumo, fechamentos e ajustes da folha lançados em OUTROS aparelhos: antes só chegavam quando o
  // app era aberto de novo (no celular a aba fica aberta por dias) — ex.: a folha da semana não mostrava os
  // pontos de domingo. Atualiza os últimos 60 dias ao voltar para o app e a cada 2 minutos, e nunca por cima
  // do que ainda está esperando para ser enviado deste aparelho.
  const pontosRecentesRef = useRef(new Map<string, number>()); // id → quando foi lançado aqui
  const ultimaAtualizacaoRef = useRef(0);
  const atualizarDadosDoBanco = async (forcar = false) => {
    if (!turnosCarregadosRef.current) return;
    const agora = Date.now();
    if (!forcar && agora - ultimaAtualizacaoRef.current < 30000) return;
    ultimaAtualizacaoRef.current = agora;
    const desde = somarDiasISO(todayISO(), -60);
    if (pendentesDoTipo("ponto").length === 0) {
      const pontos = await buscarPontos(desde);
      if (pontos !== undefined && pendentesDoTipo("ponto").length === 0) {
        const manterIds = [...pontosRecentesRef.current].filter(([, t]) => Date.now() - t < 3 * 60000).map(([id]) => id);
        dispatch({ type: "ATUALIZAR_PONTOS_RECENTES", desde, pontos, manterIds });
      }
    }
    const histOcupado = () => pendentesDoTipo("turno").length > 0 || pendentesDoTipo("turnoExcluir").length > 0 || histPendentesRef.current.size > 0;
    if (!histOcupado()) {
      try {
        const historico = await buscarHistorico(desde);
        if (!histOcupado()) dispatch({ type: "ATUALIZAR_HISTORICO_RECENTE", desde, historico });
      } catch { /* sem internet: tenta depois */ }
    }
    if (pendentesDoTipo("ajusteFolha").length === 0) await carregarAjustesFolha(dispatch);
    if (pendentesDoTipo("itemSemana").length === 0 && pendentesDoTipo("itemSemanaRemover").length === 0) await carregarItensSemana(dispatch);
    await carregarDespesas(dispatch);
  };

  // Recarrega os produtos (preço, estoque) ao voltar para o app — o dono pode ter mudado algo em outro aparelho
  const recarregarProdutos = () => {
    void carregarProdutos(dispatch, {}, false, () => { estoqueSujoRef.current = false; });
  };

  // Segurança extra: se a pessoa minimizar, trocar de app ou fechar a aba antes dos 500ms
  // terminarem, manda o que estiver pendente imediatamente, sem esperar.
  useEffect(() => {
    const flushTudo = () => { flushSincronizacaoTurno(); flushSyncPendentes(); };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flushTudo();
      else { void processar().then(atualizarTurnoAberto).then(() => atualizarDadosDoBanco()); recarregarProdutos(); }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", flushTudo);
    // Sem internet: tenta reenviar o que está esperando a cada 20 segundos
    // e atualiza o turno em andamento com o que outros aparelhos lançaram
    let voltas = 0;
    const tentarDeNovo = setInterval(() => {
      voltas += 1;
      void processar().then(atualizarTurnoAberto).then(() => {
        // a cada 2 minutos (6 × 20 s), com o app na tela
        if (voltas % 6 === 0 && document.visibilityState === "visible") return atualizarDadosDoBanco(true);
      });
    }, 20000);
    return () => {
      clearInterval(tentarDeNovo);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", flushTudo);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Envia só os fechamentos que foram fechados ou corrigidos neste aparelho (não o histórico inteiro).
  useEffect(() => {
    const pendentes = histPendentesRef.current;
    if (pendentes.size === 0) return;
    for (const t of state.historico) {
      if (pendentes.has(t.id)) {
        pendentes.delete(t.id);
        enviarTurno(t, histItensRef.current.get(t.id) ?? "todos");
        histItensRef.current.delete(t.id);
      }
    }
  }, [state.historico]);

  // Estoque: envia os produtos cuja quantidade/alerta mudou por uma ação feita aqui
  useEffect(() => {
    const antes = estoqueBaseRef.current;
    estoqueBaseRef.current = { q: state.estoqueQtd, m: state.estoqueMinimo };
    if (!estoqueSujoRef.current) return;
    estoqueSujoRef.current = false;
    const ids = new Set([...Object.keys(state.estoqueQtd), ...Object.keys(state.estoqueMinimo)]);
    for (const id of ids) {
      if (antes.q[id] === state.estoqueQtd[id] && antes.m[id] === state.estoqueMinimo[id]) continue;
      agendarSync(`estoque:${id}`, async () => enviarEstoqueProduto(stateRef.current, id));
    }
  }, [state.estoqueQtd, state.estoqueMinimo]);

  // A tela sempre atualiza na hora (não espera a internet); o envio para o Supabase acontece
  // em paralelo, "por trás".
  const dispatchComSincronizacao: React.Dispatch<Action> = (a) => {
    const antes = stateRef.current;
    dispatch(a);
    if (
      a.type === "SET_ESTOQUE_QTD" || a.type === "SET_ESTOQUE_MINIMO" || a.type === "CLOSE_SHIFT" ||
      a.type === "EDIT_HIST" || a.type === "EDIT_ATIVO" || a.type === "DELETE_TURNO"
    ) {
      estoqueSujoRef.current = true;
    }
    if (
      a.type === "START_SHIFT" || a.type === "UPDATE_ITEM" || a.type === "SYNC_TURNO_ITEMS" ||
      a.type === "UPDATE_CAIXA" || a.type === "UPDATE_MAQ" || a.type === "EDIT_ATIVO"
    ) {
      turnoSujoRef.current = true;
    }
    if (a.type === "ADD_PONTO") pontosRecentesRef.current.set(a.p.id, Date.now());
    // Quais produtos/campos mudaram (só eles vão para o banco)
    if (a.type === "START_SHIFT" || a.type === "EDIT_ATIVO") itensAlteradosRef.current = "todos";
    else if (a.type === "UPDATE_ITEM") marcarAlterado(a.productId, Object.keys(a.patch));
    else if (a.type === "SYNC_TURNO_ITEMS") {
      for (const p of a.products) if (!antes.turnoAtivo?.items[p.id]) marcarAlterado(p.id, Object.keys(COLUNA_ITEM));
    }

    if (a.type === "CLOSE_SHIFT") {
      // O envio pendente do turno aberto é cancelado: quem vai para o banco é a versão fechada
      // (com os produtos alterados aqui que ainda não tinham ido)
      if (!antes.turnoAtivo) return;
      cancelarSincronizacaoTurno();
      turnoSujoRef.current = false;
      histPendentesRef.current.add(antes.turnoAtivo.id);
      histItensRef.current.set(antes.turnoAtivo.id, pegarAlterados());
    } else if (a.type === "EDIT_HIST") {
      histPendentesRef.current.add(a.id);
      histItensRef.current.set(a.id, "todos"); // correção do dono: vale o turno inteiro
    } else if (a.type === "AJUSTAR_HERANCA") {
      const itens: ItensAlterados = Object.fromEntries(Object.keys(a.entradas ?? {}).map((pid) => [pid, ["entrada"]]));
      if (antes.turnoAtivo?.id === a.id) {
        turnoSujoRef.current = true;
        for (const pid of Object.keys(itens)) marcarAlterado(pid, ["entrada"]);
      } else {
        histPendentesRef.current.add(a.id);
        histItensRef.current.set(a.id, unirItensAlterados(histItensRef.current.get(a.id) ?? {}, itens));
      }
    } else if (a.type === "DISCARD_SHIFT") {
      if (!antes.turnoAtivo) return;
      cancelarSincronizacaoTurno();
      turnoSujoRef.current = false;
      pegarAlterados();
      enviarExclusaoTurno(antes.turnoAtivo.id);
    } else if (a.type === "DELETE_TURNO") {
      // Remove do Supabase (os itens do turno somem junto) e cancela qualquer envio pendente dele
      if (antes.turnoAtivo?.id === a.id) {
        cancelarSincronizacaoTurno();
        turnoSujoRef.current = false;
      }
      histPendentesRef.current.delete(a.id);
      enviarExclusaoTurno(a.id);
    } else if (a.type === "ADD_FUNC" || a.type === "UPDATE_FUNC" || a.type === "REMOVE_FUNC") {
      enviar("funcionario", a);
    } else if (a.type === "ADD_PONTO" || a.type === "REMOVE_PONTO" || a.type === "UPDATE_PONTO" || a.type === "UPDATE_PONTO_CONSUMO") {
      enviar("ponto", a, a.type === "UPDATE_PONTO_CONSUMO" ? { chave: `pc:${a.pontoId}|${a.productId}` } : {});
    } else if (a.type === "ADD_RETIRADA" || a.type === "REMOVE_RETIRADA") {
      enviar("retirada", a);
    } else if (a.type === "ADD_CONSUMIDOR_TURNO") {
      // Só o cabeçalho do turno muda (a lista de quem só consumiu): não reenvia os produtos
      if (antes.turnoAtivo?.id === a.turnoId) turnoSujoRef.current = true;
      else { histPendentesRef.current.add(a.turnoId); histItensRef.current.set(a.turnoId, unirItensAlterados(histItensRef.current.get(a.turnoId) ?? {}, {})); }
    } else if (a.type === "ADD_SAIDA" || a.type === "REMOVE_SAIDA") {
      enviar("saida", a);
    } else if (a.type === "SALVAR_DESPESA" || a.type === "REMOVE_DESPESA") {
      enviar("despesa", a, { chave: `despesa:${a.type === "SALVAR_DESPESA" ? a.d.id : a.id}` });
    } else if (a.type === "ADD_PRODUCT") {
      // Produto novo vai para o banco junto com o preço (o estado ainda não tem o produto: monta na hora)
      const s = { ...antes, bebidas: [...antes.bebidas, a.b], precos: { ...antes.precos, [a.b.id]: a.b.price } };
      enviarPrecoProduto(s, a.b.id);
    } else if (a.type === "SET_PRICE") {
      // Lê o preço na hora do envio (estado mais recente), então digitar "12" grava 12, não "1"
      agendarSync(`preco:${a.productId}`, async () => enviarPrecoProduto(stateRef.current, a.productId));
    } else if (a.type === "REMOVE_PRODUCT") {
      enviar("produtoRemover", a.productId, { chave: `produto-remover:${a.productId}` });
    } else if (a.type === "SET_DESCONTO_FUNCIONARIO") {
      // O valor é lido na hora do envio (estado mais recente), então digitar "30" grava 30, não "3"
      const chave = `desconto:${a.username}|${a.productId}`;
      agendarSync(chave, async () => {
        const cfg = stateRef.current.descontosPorFuncionario[a.username]?.[a.productId];
        if (cfg) enviar("desconto", descontoToRow(a.username, a.productId, cfg), { chave });
      });
    } else if (a.type === "REMOVE_DESCONTO_FUNCIONARIO") {
      const chave = `desconto:${a.username}|${a.productId}`;
      cancelarSyncPendente(chave);
      // Mesma chave do envio do desconto: se ele ainda estava esperando a internet, a remoção o substitui
      enviar("descontoRemover", { username: a.username, productId: a.productId }, { chave });
    } else if (a.type === "SET_ITEM_SEMANA") {
      // Lido na hora do envio (digitar "30" grava 30, não "3")
      const chave = `itemSemana:${a.item.id}`;
      agendarSync(chave, async () => {
        const i = stateRef.current.itensSemana[a.item.id];
        if (!i) return;
        enviar("itemSemana", { id: i.id, semana_inicio: i.semana, tipo: i.tipo, descricao: i.descricao?.trim() || null,
          product_id: i.productId ?? null, valor: i.valor || 0 }, { chave });
      });
    } else if (a.type === "REMOVE_ITEM_SEMANA") {
      const chave = `itemSemana:${a.id}`;
      cancelarSyncPendente(chave);
      enviar("itemSemanaRemover", a.id, { chave });
    } else if (a.type === "SET_AJUSTE_FOLHA") {
      // Lido na hora do envio: digitar "30" grava 30, não "3"
      agendarSync(`ajuste:${a.username}|${a.semana}`, async () => enviarAjusteFolha(stateRef.current, a.username, a.semana));
    } else if (a.type === "SET_CONFIG_GERAL" || a.type === "SET_TAXAS_MAQUININHA") {
      agendarSync("config_geral", async () => {
        const st = stateRef.current;
        enviar("config", { cfg: st.configGeral, taxas: st.taxasMaquininha }, { chave: "config" });
      });
    }
  };

  return <StoreCtx.Provider value={{ state, dispatch: dispatchComSincronizacao }}>{children}</StoreCtx.Provider>;
}

export function useStore() {
  const c = useContext(StoreCtx);
  if (!c) throw new Error("StoreProvider missing");
  return c;
}
