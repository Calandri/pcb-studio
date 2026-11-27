/**
 * THE VIAS AN IMPORT WROTE (a point with a via in a `pcb_routes` entry marked
 * `importato`), MOVED BY AN AGENT, on the person's own asking.
 *
 * On a board imported from another CAD every piece of copper is a hand route of
 * manual-edits.json: tm-4l-q1 has 986 of them, 452 of which are vias. Such a via
 * is a route of its own (two points in one place on two layers, with its sizes)
 * and the traces that reach it are routes that end there. In the viewer it is
 * moved by dragging it (the traces on every layer follow, and the routes are
 * rewritten in their place: see riscritte); only the browser session could, and
 * an agent needing three vias moved by a hundredth of a millimetre to close
 * three narrow distances could not. The file stays forbidden to write_file: this
 * is the one narrow way in for these vias, next to vie-incollate.ts for the
 * pasted ones. And only:
 *  - MOVING: never taking out, never adding, never another size or other layers
 *    (a request that says anything but net, from and to is refused);
 *  - vias NAMED by net and place, found in an `importato` route (a pasted one, a
 *    via of the files, one drawn in Instrada are refused, and said which);
 *  - a little: at most MAX_SPOSTAMENTO_MM each, on the grid of the file (0.001):
 *    a fine correction, not a reroute.
 *
 * HOW IT MOVES IS THE VIEWER'S, not a second way: the model of the board the
 * gesture solves on (leggiModello), the move of a via (spostaVia: the stretches
 * that reach it on every layer are drawn again, at 0, 45 or 90 degrees and as
 * wide as they were, and the distances of the project are kept) and the
 * rewriting of the hand routes it touched (riscritteDellaMossa, applyCopperPatch).
 * The routes that end on the via follow it: a trace of the same net that is hand
 * copper (imported or drawn) is rewritten too, and one that is copper of the
 * files cannot follow, so the move is refused: a connection is never left open.
 *
 * THEN THE CHECKS OF A SAVE, on the saved board and with the rules of the
 * project (verificaRame): the stretches and the vias that moved against pads,
 * traces, vias, holes and the edge, the strip of mask between a via and the
 * opening of a pad (minViaToPadOpeningMm) and the flex zones. Nothing is
 * written that breaks a distance that held, or moves one elsewhere.
 *
 * WHO. The browser session with edit rights, as for every edit; with a personal
 * token, only who owns the project (its author, or an owner or admin of its
 * organization: canManageProject), the same rule as the pasted vias.
 *
 * All of one request or nothing: a via not found, found twice, blocked or a
 * distance broken writes nothing, and says which via, against what, by how
 * much. Every write is logged with who, what and every entry before and after.
 * It does not compile: saving and compiling are two gestures.
 */
import { withLibrary, motivoSenzaSegreti } from "./agent-tools";
import { resolveDesignRules, type DesignRules } from "./design-rules";
import { pointSegDistance } from "./drc";
import { classeErrore } from "./error-cause";
import { boardStanding, commitManualEdits } from "./manual-edits-store";
import { applyCopperPatch, countManualEdits, type ManualEdits } from "./manual-edits";
import { applyManualRoutes, manualRouteKey, type ManualRoute, type ManualRoutePoint } from "./manual-routes";
import { getCompileCache, getProject } from "./project-store";
import { leggiModello, type PistaDelModello } from "./spinta/modello";
import { nomeDellaPista, spostaVia, type Blocco } from "./spinta/mosse";
import { seAncoraQuella } from "./spinta/porte";
import { riscritteDellaMossa } from "./spinta/salvataggio";
import { leggiRame, REGOLE_DI_DISTANZA, verificaRame } from "./spinta/verifica";
import { posto, puoCorreggereVieIncollate, rete, type SpostamentoDiVia } from "./vie-incollate";

/** vias in one request: a hand of fine corrections, never the board */
export const MAX_VIE_IMPORTATE = 20;
/** how far one via goes at most (mm): a fine correction, not a reroute */
export const MAX_SPOSTAMENTO_MM = 0.5;
/** a via is found where the request says it stands within this (mm): the file keeps four decimals */
const STESSO_POSTO_MM = 1e-4;
/** what a hair of arithmetic is, on a number of the board */
const EPS = 1e-9;
/** what the rewriting of the routes of ONE via may carry: the limits of a save of the viewer, read the same way (leggiRame) */
const LIMITI_DI_UNA_VIA = { maxRoutes: 500, maxPoints: 20_000, maxVias: 0 } as const;

/**
 * The checks of the DRC whose new violations refuse the move: the distances of a
 * fine correction (copper, holes, edge), the strip of mask between the ring of a
 * via and the opening of a pad, and the rules of the flex zones. A violation that
 * was already there, at the same place, is not this move's.
 */
export const REGOLE_DELLE_VIE_IMPORTATE: ReadonlySet<string> = new Set([
  ...REGOLE_DI_DISTANZA,
  "pad_opening_clearance",
  "flex_plated_hole",
  "flex_copper_layer",
  "flex_copper_window",
  "flex_edge_clearance",
]);

export interface RichiestaVieImportate {
  sposta: SpostamentoDiVia[];
}

const CHIAVI_DELLA_RICHIESTA = new Set(["projectId", "action", "move"]);
const CHIAVI_DI_UNA_VIA = new Set(["net", "from", "to"]);
const CHIAVI_DI_UN_POSTO = new Set(["x", "y"]);

/** a coordinate stands on the grid the imported copper is read on: 0.001 mm, a micron */
const alMicron = (v: number): boolean => Math.abs(v * 1000 - Math.round(v * 1000)) <= 1e-6;
const mm3 = (v: number): string => String(Math.round(v * 1000) / 1000);
const dove = (p: { x: number; y: number }): string => `(${mm3(p.x)}, ${mm3(p.y)})`;
const nomina = (s: SpostamentoDiVia): string => `la via ${s.net} in ${dove(s.from)}`;
const inPiu = (o: Record<string, unknown>, ammesse: ReadonlySet<string>): string =>
  Object.keys(o)
    .filter((k) => !ammesse.has(k))
    .slice(0, 5)
    .join(", ")
    .slice(0, 80);

/**
 * The request, checked: `move` [{net, from: {x, y}, to: {x, y}}], at least one
 * and at most MAX_VIE_IMPORTATE, finite coordinates on the scale of a board, the
 * new place on the grid of 0.001 mm and at most MAX_SPOSTAMENTO_MM from the old,
 * a net by its name, nothing else in it (a size, a layer, another list: it is
 * not read around, it is refused), no via named twice and none moved onto the
 * place of another. A string says what is wrong.
 */
export function leggiRichiestaVieImportate(body: Record<string, unknown>): RichiestaVieImportate | string {
  const altro = inPiu(body, CHIAVI_DELLA_RICHIESTA);
  if (altro) return `la richiesta porta solo projectId, action e move (in piu': ${altro}): qui si spostano vie importate, non si cambia altro`;
  const raw = body.move;
  if (!Array.isArray(raw)) return "move e' una lista di vie da spostare";
  if (raw.length === 0) return "nessuna via da spostare";
  if (raw.length > MAX_VIE_IMPORTATE) return `troppe vie in una richiesta (massimo ${MAX_VIE_IMPORTATE})`;
  const sposta: SpostamentoDiVia[] = [];
  for (const [i, v] of raw.entries()) {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return `move[${i}]: non e' una via`;
    const q = v as Record<string, unknown>;
    const altroQui = inPiu(q, CHIAVI_DI_UNA_VIA);
    if (altroQui) return `move[${i}]: una via porta solo net, from e to (in piu': ${altroQui}): si sposta, non si cambiano le sue misure ne' i suoi strati`;
    const net = rete(q.net);
    const from = posto(q.from);
    const to = posto(q.to);
    if (!net) return `move[${i}]: la rete va scritta col suo nome (lettere, cifre e _)`;
    if (!from || !to || inPiu(q.from as Record<string, unknown>, CHIAVI_DI_UN_POSTO) || inPiu(q.to as Record<string, unknown>, CHIAVI_DI_UN_POSTO)) {
      return `move[${i}]: from e to sono {"x": ..., "y": ...} in mm, e nient'altro`;
    }
    if (from.x === to.x && from.y === to.y) return `move[${i}]: from e to sono lo stesso posto`;
    if (!alMicron(to.x) || !alMicron(to.y)) return `move[${i}]: il posto nuovo va sulla griglia di 0.001 mm (un micron), come il rame importato`;
    const lontano = Math.hypot(to.x - from.x, to.y - from.y);
    if (lontano > MAX_SPOSTAMENTO_MM + EPS) {
      return `move[${i}]: ${mm3(lontano)} mm sono troppi (massimo ${MAX_SPOSTAMENTO_MM} mm per via): e' una correzione fine, non un reinstradamento`;
    }
    sposta.push({ net, from, to });
  }
  const dai = new Set<string>();
  for (const s of sposta) {
    const k = `${s.net}@${s.from.x},${s.from.y}`;
    if (dai.has(k)) return `${nomina(s)} e' nominata due volte`;
    dai.add(k);
  }
  // a place is one via's: two vias onto one place, or one onto the place of another, are not a correction
  const posti = new Map<string, number>();
  for (const s of sposta) for (const p of [s.from, s.to]) posti.set(`${p.x},${p.y}`, (posti.get(`${p.x},${p.y}`) ?? 0) + 1);
  const doppio = sposta.find((s) => (posti.get(`${s.to.x},${s.to.y}`) ?? 0) > 1 || (posti.get(`${s.from.x},${s.from.y}`) ?? 0) > 1);
  if (doppio) return `${nomina(doppio)}: il suo posto, vecchio o nuovo, e' anche di un'altra via della richiesta`;
  return { sposta };
}

/** who may: the session with edit rights, or a personal token of who owns the project (see puoCorreggereVieIncollate) */
export const puoSpostareVieImportate = puoCorreggereVieIncollate;

/** where a change of layer of an imported route stands: the entry of `pcb_routes` and the point it changes layer at */
interface ViaDelFile {
  route: number;
  x: number;
  y: number;
}

const vicino = (p: { x: number; y: number }, q: { x: number; y: number }, tolleranza: number): boolean =>
  Math.abs(p.x - q.x) <= tolleranza + EPS && Math.abs(p.y - q.y) <= tolleranza + EPS;

/** the places where a route changes layer: a via is two points in one place on two layers */
function cambiDiStrato(route: ManualRoute): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  for (let k = 1; k < route.points.length; k++) {
    const a = route.points[k - 1];
    const b = route.points[k];
    if (a.layer !== b.layer && vicino(a, b, 1e-6)) out.push({ x: b.x, y: b.y });
  }
  return out;
}

/** the entries of `pcb_routes` with an imported via of that net where the request says (one entry, however many changes of layer it has there) */
function vieImportateIn(edits: ManualEdits, net: string, x: number, y: number): ViaDelFile[] {
  const out: ViaDelFile[] = [];
  edits.pcb_routes.forEach((r, route) => {
    if (r.importato !== true || r.replaces || r.net !== net) return;
    const qui = cambiDiStrato(r).find((p) => vicino(p, { x, y }, STESSO_POSTO_MM));
    if (qui) out.push({ route, ...qui });
  });
  return out;
}

/** why there is no imported via there, in the words of what is there instead */
function nonTrovata(edits: ManualEdits, s: SpostamentoDiVia): { status: number; error: string } {
  const cosa = nomina(s);
  if (edits.pcb_vias.some((v) => v.aggiunta === true && v.net === s.net && vicino(v.to, s.from, STESSO_POSTO_MM))) {
    return { status: 404, error: `${cosa} e' una via incollata, non importata: si sposta con l'azione pasted_vias` };
  }
  if (edits.pcb_vias.some((v) => v.net === s.net && !v.aggiunta && (vicino(v.to, s.from, STESSO_POSTO_MM) || vicino(v.from, s.from, STESSO_POSTO_MM)))) {
    return { status: 404, error: `${cosa} e' una via dei file del progetto, non importata: da qui si spostano solo le vie importate` };
  }
  const altre = edits.pcb_routes.filter((r) => !r.replaces && cambiDiStrato(r).some((p) => vicino(p, s.from, STESSO_POSTO_MM)));
  const diAltraRete = altre.find((r) => r.importato === true && r.net !== s.net);
  if (diAltraRete) return { status: 404, error: `${cosa}: li' c'e' una via importata, ma e' della rete ${diAltraRete.net ?? "senza nome"}` };
  if (altre.some((r) => r.importato !== true)) {
    return { status: 404, error: `${cosa} e' di una pista disegnata a mano, non importata: da qui si spostano solo le vie importate` };
  }
  return { status: 404, error: `nessuna via importata di rete ${s.net} in ${dove(s.from)} (le vie dei file, quelle incollate e quelle disegnate a mano non si toccano)` };
}

/** how far a point is from a path, mm: from its stretches, or from its point when it has no stretch (the route of a via) */
function distanzaDalPercorso(p: { x: number; y: number }, punti: readonly ManualRoutePoint[]): number {
  let d = Infinity;
  for (let i = 1; i < punti.length; i++) {
    const a = punti[i - 1];
    const b = punti[i];
    if (a.layer === b.layer) d = Math.min(d, pointSegDistance(p.x, p.y, a.x, a.y, b.x, b.y));
  }
  if (d === Infinity && punti.length > 0) d = Math.hypot(p.x - punti[0].x, p.y - punti[0].y);
  return d;
}

/** the sentence of a move that was blocked: what blocks, where, how far the copper would be and how far it must stay */
function fraseDelBlocco(b: Blocco): string {
  const misura = b.distanza !== undefined && b.richiesta !== undefined ? `: a ${mm3(b.distanza)} mm, ne servono ${mm3(b.richiesta)} mm` : "";
  return `${b.messaggio}${misura} (vicino a ${dove(b.dove)}${b.dove.layer ? ` su ${b.dove.layer}` : ""})`;
}

type Punto = { x: number; y: number };
type PuntoDiStrato = { x: number; y: number; layer: string };

export interface ViaSpostata {
  net: string;
  from: Punto;
  to: Punto;
  /** how many entries of `pcb_routes` went with it: its own and the traces that end on it */
  voci: number;
}

/** an entry of `pcb_routes` as the move rewrote it: its key before and after, and only the points that changed */
export interface VoceRiscritta {
  net?: string;
  prima: string;
  dopo: string;
  tolti: PuntoDiStrato[];
  aggiunti: PuntoDiStrato[];
}

export interface RisultatoDelCalcolo {
  edits: ManualEdits;
  spostate: ViaSpostata[];
  riscritte: VoceRiscritta[];
}

export type EsitoDelCalcolo = RisultatoDelCalcolo | { problema: { status: number; error: string } };

const chiaveDelPunto = (p: ManualRoutePoint): string => `${p.x},${p.y},${p.layer}`;
const senzaLarghezza = (p: ManualRoutePoint): PuntoDiStrato => ({ x: p.x, y: p.y, layer: p.layer });

/** the points that are in one path and not in the other, by place and layer */
function puntiCambiati(da: readonly ManualRoutePoint[], a: readonly ManualRoutePoint[]): PuntoDiStrato[] {
  const stanno = new Set(a.map(chiaveDelPunto));
  return da.filter((p) => !stanno.has(chiaveDelPunto(p))).map(senzaLarghezza);
}

/** what one request leaves of the file: the pure part (the file, the saved board and the rules in, the file out or why not) */
export function calcolaSpostamento(args: {
  current: ManualEdits;
  circuitJson: unknown[];
  regole: DesignRules;
  richiesta: RichiestaVieImportate;
  gesto: string;
  quando: string;
}): EsitoDelCalcolo {
  const { current, circuitJson, regole, richiesta, gesto, quando } = args;
  const vie = { viaDiameter: regole.minViaDiameterMm, viaHoleDiameter: regole.minViaHoleMm };
  const nonProblema = (status: number, error: string): { problema: { status: number; error: string } } => ({ problema: { status, error } });

  /** the file as the moves leave it so far: each via is moved on the board of the file as it is by then, so two vias on one trace, or near, see each other */
  let lavoro = current;
  /** for each via of the request, the paths its move rewrote, as they are now: where a distance that breaks is looked for */
  const percorsi: Array<ManualRoutePoint[][]> = [];
  const voci: number[] = [];

  for (const s of richiesta.sposta) {
    const trovate = vieImportateIn(lavoro, s.net, s.from.x, s.from.y);
    if (trovate.length === 0) return { problema: nonTrovata(lavoro, s) };
    if (trovate.length > 1) {
      return nonProblema(409, `${nomina(s)}: ce ne sono ${trovate.length} nello stesso posto (voci ${trovate.map((t) => t.route).join(" e ")} di pcb_routes), non so quale spostare: niente scritto`);
    }
    const nelFile = trovate[0];
    const route = lavoro.pcb_routes[nelFile.route];
    const lontano = Math.hypot(s.to.x - nelFile.x, s.to.y - nelFile.y);
    if (lontano > MAX_SPOSTAMENTO_MM + EPS) {
      return nonProblema(400, `${nomina(s)}: ${mm3(lontano)} mm dal posto dove sta sono troppi (massimo ${MAX_SPOSTAMENTO_MM} mm per via)`);
    }
    const chiave = manualRouteKey(route);

    // the board of the file as it is now, from the saved one: what the model of the gesture is read from
    const scheda = applyManualRoutes({ circuitJson, routes: lavoro.pcb_routes, vias: lavoro.pcb_vias, ...vie }).circuitJson;
    const modello = leggiModello(scheda, regole);
    const via = modello.vie.find(
      (v) => v.aMano && vicino(v, nelFile, STESSO_POSTO_MM) && v.attacchi.some((a) => modello.piste[a.pista].aMano === chiave),
    );
    if (!via) return nonProblema(409, `${nomina(s)}: nel file c'e', ma non sulla scheda salvata: compila e riprova`);

    const mossa = spostaVia(modello, via.indice, s.to);
    if (!mossa.ok) return nonProblema(409, `${nomina(s)} verso ${dove(s.to)}: ${fraseDelBlocco(mossa.blocco)}. Niente scritto`);
    if (mossa.piste.length === 0) return nonProblema(409, `${nomina(s)}: la mossa non cambia niente (il posto nuovo, sulla griglia, e' quello di prima)`);

    /*
     * Every trace that follows the via must be hand copper the file holds as a
     * route: it is rewritten in its place. Copper of the files would need a
     * correction, which is adding something to the file, and this does not.
     */
    const aMano = (p: PistaDelModello): boolean => p.aMano !== null;
    const dei = mossa.piste.map((m) => modello.piste[m.pista]).find((p) => !aMano(p));
    if (dei) {
      return nonProblema(409, `${nomina(s)}: la pista ${nomeDellaPista(dei)} che arriva sulla via non e' rame a mano (e' rame dei file o una sua correzione), e non puo' seguirla: la via non si sposta da qui, niente scritto`);
    }
    const riscritte = riscritteDellaMossa(modello, mossa);
    if (!riscritte.some((r) => r.chiave === chiave)) {
      return nonProblema(409, `${nomina(s)}: la sua voce di pcb_routes non e' tra quelle che la mossa riscrive, niente scritto`);
    }
    for (const r of riscritte) {
      const sua = lavoro.pcb_routes.find((x) => manualRouteKey(x) === r.chiave);
      if (!sua || sua.replaces || sua.arco) {
        return nonProblema(409, `${nomina(s)}: una pista che arriva sulla via non e' una voce di pcb_routes che si possa riscrivere (una curva, o una correzione): niente scritto`);
      }
    }
    // read as strictly as a save of the viewer reads them (points on the grid of 0.001 mm, a key, a path)
    const letto = leggiRame({ gesto, riscritte }, LIMITI_DI_UNA_VIA, quando);
    if ("errore" in letto) return nonProblema(409, `${nomina(s)}: ${letto.errore}`);
    lavoro = applyCopperPatch(lavoro, letto.rame).edits;
    percorsi.push(riscritte.map((r) => r.points));
    voci.push(riscritte.length);
  }

  /*
   * What the moves rewrote, as ONE patch on the file as it was: each entry by its
   * key there and its final path (a trace two of the vias stand on was rewritten
   * twice, and is one entry here). The list keeps its order and its length, so an
   * entry that is not the same object is one that was rewritten.
   */
  const riscritteDelFile = current.pcb_routes.flatMap((r, i) =>
    lavoro.pcb_routes[i] === r ? [] : [{ chiave: manualRouteKey(r), points: lavoro.pcb_routes[i].points, gesto, at: quando }],
  );
  const patch = { routes: [], vias: [], riscritte: riscritteDelFile };
  const esito = verificaRame({ circuitJson, regole, correnti: current, rame: patch, guardate: REGOLE_DELLE_VIE_IMPORTATE });
  if (!esito.ok) {
    // which via: the one whose rewritten copper is nearest to where the distance breaks
    const punto = esito.violazione?.points?.[0];
    let chi: SpostamentoDiVia | null = richiesta.sposta.length === 1 ? richiesta.sposta[0] : null;
    if (!chi && punto) {
      let meglio = Infinity;
      for (const [i, s] of richiesta.sposta.entries()) {
        const d = Math.min(...percorsi[i].map((p) => distanzaDalPercorso(punto, p)));
        if (d < meglio) {
          meglio = d;
          chi = s;
        }
      }
    }
    const di = chi ? `${nomina(chi)} verso ${dove(chi.to)}: ` : "una delle vie spostate: ";
    /*
     * A distance the check did not see broken THERE before: a new one, or one that
     * was broken and still is, a little further on (a via moved away from a pad,
     * not far enough). Both refuse, and the words say so: a narrow distance is
     * closed, not just made less narrow.
     */
    const perche = esito.violazione
      ? `dopo la mossa c'e' una distanza rotta che prima li' non c'era: ${esito.violazione.message} ` +
        "(una distanza gia' rotta va chiusa del tutto, non solo ridotta)"
      : esito.motivo;
    return nonProblema(409, `spostamento rifiutato, niente scritto: ${di}${perche}`);
  }

  // what is written is what was verified: the patch on the file as it was
  const scritto = applyCopperPatch(current, patch);
  const riscritte: VoceRiscritta[] = scritto.added.riscritte?.map(({ chiave, route }) => {
    const era = current.pcb_routes.find((r) => manualRouteKey(r) === chiave)!;
    return {
      ...(route.net ? { net: route.net } : {}),
      prima: chiave,
      dopo: manualRouteKey(route),
      tolti: puntiCambiati(era.points, route.points),
      aggiunti: puntiCambiati(route.points, era.points),
    };
  }) ?? [];
  return {
    edits: scritto.edits,
    spostate: richiesta.sposta.map((s, i) => ({ net: s.net, from: s.from, to: s.to, voci: voci[i] })),
    riscritte,
  };
}

export type EsitoVieImportate =
  | { ok: true; spostate: ViaSpostata[]; riscritte: VoceRiscritta[]; counts: ReturnType<typeof countManualEdits>; avviso?: string }
  | { ok: false; status: number; error: string };

/**
 * What a request that moved vias answers, in the words of the other answers of
 * /api/manual-edits (the REST action and the MCP tool give the same): the vias
 * as asked, how many entries of the file went with each, and for each entry
 * rewritten its key before and after (what undoes it) and only the points that
 * changed, not its whole path.
 */
export function rispostaDelleVieImportate(esito: Extract<EsitoVieImportate, { ok: true }>) {
  return {
    ok: true as const,
    moved: esito.spostate.map((v) => ({ net: v.net, from: v.from, to: v.to, entries: v.voci })),
    rewritten: esito.riscritte.map((v) => ({ ...(v.net ? { net: v.net } : {}), key: { before: v.prima, after: v.dopo }, removed: v.tolti, added: v.aggiunti })),
    counts: esito.counts,
    ...(esito.avviso ? { avviso: esito.avviso } : {}),
  };
}

/** the most entries the log lists one by one: a hand of vias is a few dozen, a log line is not a file */
const NEL_LOG = 40;

/**
 * Moves the vias, in one write of manual-edits.json (on a conflict it runs again
 * on the fresh file). `chi` goes in the log. Needs the saved board: the moves
 * are solved and checked on it, as a drag in the viewer is.
 */
export async function spostaVieImportate(projectId: string, chi: string, richiesta: RichiestaVieImportate): Promise<EsitoVieImportate> {
  try {
    const scheda = await getCompileCache(projectId).catch(() => null);
    if (!scheda?.circuitJson) return { ok: false, status: 409, error: "nessuna scheda compilata: compila prima di spostare le vie" };
    const meta = await seAncoraQuella(projectId, scheda);
    if (!meta) return { ok: false, status: 409, error: "la scheda e' stata risalvata mentre leggevo: riprova" };
    const files = await getProject(projectId);
    const regole = resolveDesignRules(files).rules;
    // a board saved before the base existed gets it before the first hand edit (bookkeeping only, see board-base.ts)
    if (!meta.base) {
      try {
        await boardStanding(projectId, meta, await withLibrary(files));
      } catch {
        /* the edit is saved all the same */
      }
    }

    const quando = new Date().toISOString();
    const gesto = `token-${quando.replace(/\D/g, "").slice(0, 17)}`;
    let problema: { status: number; error: string } | null = null;
    let fatto: RisultatoDelCalcolo | null = null;
    const { edits, avviso } = await commitManualEdits(projectId, meta, (current) => {
      // may run again on a conflict, on the file somebody else just wrote: everything is found and checked again there
      problema = null;
      fatto = null;
      const esito = calcolaSpostamento({ current, circuitJson: scheda.circuitJson as unknown[], regole, richiesta, gesto, quando });
      if ("problema" in esito) {
        problema = esito.problema;
        return null;
      }
      fatto = esito;
      return esito.edits;
    });
    if (problema) return { ok: false, ...(problema as { status: number; error: string }) };
    const scritto = fatto as RisultatoDelCalcolo | null;
    if (!scritto) return { ok: false, status: 409, error: "niente scritto: la richiesta non ha cambiato nulla" };
    // in the function log: who, what, every entry before and after (its key, and the points it lost and gained: what undoes it)
    const breve = (v: ViaSpostata) => `${v.net}${dove(v.from)}->${dove(v.to)}`;
    const punti = (lista: PuntoDiStrato[]) => lista.map((p) => `${dove(p)}${p.layer}`).join(" ");
    const voce = (v: VoceRiscritta) => `${v.prima} -> ${v.dopo} (-${v.tolti.length} +${v.aggiunti.length} punti: -[${punti(v.tolti)}] +[${punti(v.aggiunti)}])`;
    const elenco = scritto.riscritte.slice(0, NEL_LOG).map(voce).join("; ");
    console.log(
      `[manual-edits ${projectId}] vie importate da ${chi}: spostate ${scritto.spostate.length} [${scritto.spostate.map(breve).join(" ")}], ` +
        `voci riscritte ${scritto.riscritte.length} [${elenco}${scritto.riscritte.length > NEL_LOG ? `; +${scritto.riscritte.length - NEL_LOG} altre` : ""}]`,
    );
    return { ok: true, spostate: scritto.spostate, riscritte: scritto.riscritte, counts: countManualEdits(edits), ...(avviso ? { avviso } : {}) };
  } catch (err) {
    // the driver's own words stay in the log, cleaned of addresses and credentials; whoever asked gets the kind of failure
    console.error(`[manual-edits ${projectId}] vie importate NON spostate: ${motivoSenzaSegreti(err)}`);
    return { ok: false, status: 409, error: `vie NON spostate (${classeErrore(err)}): riprova tra poco` };
  }
}
