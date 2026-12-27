import { useEffect, useState } from "react";
import { supabase } from "../lib/supabaseClient";

const fields = [
  { key: "batterie_kwh", title: "Capacité (kWh)", ref: "capacity" },
  { key: "batterie_soh_pct", title: "Santé (SOH en %)", ref: "soh" },
] as const;

type Key = typeof fields[number]["key"];
export type Battery = Record<Key, number | null>;
export type Draft = Partial<Record<Key, string>>;
type Technical = {
  unit: string; capacity: number | null; planSoh: number | null;
  actual: number | null; measuredAt: string | null;
  assigned: boolean; powerSource?: 'manuel' | 'flipturn' | 'absent'; power: number | null; checkedAt: string | null;
};
const localDate = (iso: string) => new Date(iso).toLocaleDateString("fr-CA",
  { day: "numeric", month: "short", timeZone: "America/Toronto" });
const numberText = (n: number | null | undefined) => n == null ? "" : String(n).replace(".", ",");

type Summary = {
  unit: string; site: string | null; port: string | null; circuit: string | null;
  capacity: number | null; soh: number | null; max: number | null;
  am: string | null; pm: string | null;
  rows: [string, string, number, number][];
};

export function batteryPatch(draft: Draft) {
  const patch: Partial<Battery> = {};
  for (const { key, title } of fields) {
    if (draft[key] === undefined) continue;
    const raw = draft[key]!.trim().replace(",", ".");
    if (!raw) {
      patch[key] = null;
      continue;
    }
    const n = Number(raw);
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) || !Number.isFinite(n) ||
        (key === "batterie_soh_pct" ? n > 100 : n <= 0)) {
      throw new Error(title + (key === "batterie_soh_pct"
        ? " — entrez un pourcentage de 0 à 100." : " — entrez une valeur supérieure à zéro."));
    }
    patch[key] = n;
  }
  return patch;
}

function average(rows: Summary["rows"], period: string) {
  const pairs = new Map<string, [number, number]>();
  for (const [day, slot, start, end] of rows) {
    if (slot === period) pairs.set(day, [start, end]);
  }
  const valid = [...pairs].filter(([, [a,b]]) => Number.isFinite(a) && Number.isFinite(b) &&
    a > 0 && a <= 100 && b >= 0 && b <= a).sort(([a],[b]) => b.localeCompare(a)).slice(0,5);
  function mean(i: 0 | 1) {
    if (!valid.length) return "—";
    return (valid.reduce((sum, [, pair]) => sum + pair[i], 0) / valid.length)
      .toLocaleString("fr-CA", { maximumFractionDigits: 1 }) + " %";
  }
  return { out: mean(0), back: mean(1), last: valid[0]?.[0] };
}

function ChargeSummary({ info, serial }: { info: Summary; serial: string }) {
  const am = average(info.rows, "AM");
  const pm = average(info.rows, "PM");
  const day = [am.last, pm.last].filter(Boolean).sort().pop();
  const station = info.port ? serial || "ID Flipturn " + info.port : "Sans borne";
  return (
    <div style={{ borderTop: "1px solid var(--border)", paddingTop: 12 }}>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "space-between" }}>
        <strong>{[info.site, info.circuit && "Circuit " + info.circuit].filter(Boolean).join(" · ") || "Planification"}</strong>
        <span style={{ overflowWrap: "anywhere" }}>{info.port ? "Borne · " : ""}{station}</span>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "auto repeat(3, minmax(0,1fr))",
        gap: "8px 4px", textAlign: "right", fontSize: 14, marginTop: 12, alignItems: "end" }}>
        <span/><span className="muted">Départ</span>
        <span className="muted">SOC départ</span><span className="muted">SOC retour</span>
        <strong>AM</strong><span>{info.am ?? "—"}</span><span>{am.out}</span><strong>{am.back}</strong>
        <strong>PM</strong><span>{info.pm ?? "—"}</span><span>{pm.out}</span><strong>{pm.back}</strong>
      </div>
      <div className="muted" style={{ fontSize: 13, marginTop: 10 }}>
        Planification en essai{day ? " · SOC moyens · Dernier trajet le " +
          new Date(day + "T12:00:00Z").toLocaleDateString("fr-CA", { day:"numeric", month:"short", year:"numeric", timeZone:"UTC" }) : " · Aucun SOC disponible"}
      </div>
    </div>
  );
}

type Props = {
  unit: Battery & { id: string; no_unite: string };
  savedNumber: string;
  draft: Draft;
  change: (patch: Draft) => void;
  editable: boolean;
};

export default function BatterieRecharge({ unit, savedNumber, draft, change, editable }: Props) {
  const [info, setInfo] = useState<Summary | null>(null);
  const [technical, setTechnical] = useState<Technical | null>(null);
  const [serial, setSerial] = useState("");
  const [note, setNote] = useState("Lecture de la planification…");
  const id = unit.id;
  const renamed = unit.no_unite?.trim() !== savedNumber.trim();

  useEffect(() => {
    let active = true;
    let pending = false;
    let port = "";
    async function read() {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const [tech, { data, error }] = await Promise.all([
          supabase.rpc("atelier_batterie", { p_id: id }),
          supabase.rpc("atelier_recharge_unite", { p_id: id }),
        ]);
        if (active) setTechnical(!tech.error && tech.data?.unit === savedNumber.trim() ? tech.data : null);
        if (!active) return;
        if (error || !data || data.duplicate || data.unit !== savedNumber.trim()) {
          setInfo(null);
          setNote(error?.code === "42501" ? "Accès Énergie requis pour voir la planification."
            : error ? "Planification indisponible."
            : data?.duplicate ? "Numéro d’unité en double. Affectation à vérifier."
            : "Aucune planification associée.");
          return;
        }
        setInfo(data);
        if (port !== data.port) setSerial("");
        port = data.port;
        if (port) {
          const result = await supabase.functions.invoke("gb-ab-series-lecture").catch(() => null);
          if (!active) return;
          const map: Record<string, string> = result?.data?.serials ?? {};
          const value = map[port] || "";
          const duplicate = value && Object.values(map).filter(s => s?.toUpperCase() === value.toUpperCase()).length > 1;
          setSerial(duplicate ? value + " · ID " + port : value);
        }
      } catch {
        if (active) { setTechnical(null); setInfo(null); setNote("Planification indisponible."); }
      } finally { pending = false; }
    }
    void read();
    const timer = window.setInterval(read, 300000);
    document.addEventListener("visibilitychange", read);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [id, savedNumber]);

  const plan = renamed ? null : info;
  const live = renamed ? null : technical;
  const measured = live?.actual != null;
  const power = !live ? "—" : !live.assigned ? "Sans borne" : live.power == null ? "Non fournie" : numberText(live.power);
  return (
    <section aria-label="Batterie et recharge" style={{ display: "grid", gap: 12, border: "1px solid var(--border)", borderRadius: 12, padding: 12, marginBlock: 6 }}>
      <div style={{ fontWeight: 900, fontSize: 16 }}>Batterie et recharge</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 180px), 1fr))", gap: 10 }}>
        {fields.map(({ key, title }) => {
          const health = key === "batterie_soh_pct";
          const fallback = health ? live?.planSoh ?? plan?.soh : live?.capacity ?? plan?.capacity;
          const locked = health && measured;
          const value = locked ? numberText(live?.actual) :
            draft[key] ?? numberText(unit[key] ?? fallback);
          const origin = locked && live?.measuredAt ? "Samsara · " + localDate(live.measuredAt)
            : draft[key] != null || unit[key] != null ? "Atelier"
            : fallback != null ? (health ? "Plan · non mesuré" : "Planification") : "";
          return (
            <label key={key} style={{ display:"grid", gap: 5, fontWeight: 800, fontSize: 14, alignContent:"start" }}>
              {title}
              <input className="input" inputMode="decimal" disabled={!editable || locked} value={value}
                placeholder="—" onChange={e => change({ [key]: e.target.value })}/>
              {origin && <span className="muted" style={{ fontSize: 12, fontWeight: 500 }}>{origin}</span>}
            </label>
          );
        })}
        <label style={{ display:"grid", gap: 5, fontWeight: 800, fontSize: 14, alignContent:"start" }}>
          Puissance max. borne (kW)
          <input className="input" readOnly disabled value={power}/>
          {live?.assigned && <span className="muted" style={{ fontSize: 12, fontWeight: 500 }}>
            {live.powerSource === "manuel" ? "Secours manuel" : "Flipturn"}{live.checkedAt ? " · " + localDate(live.checkedAt) : ""}
          </span>}
        </label>
      </div>
      {plan ? <ChargeSummary info={plan} serial={serial}/> :
        <div className="muted">{renamed ? "Enregistrez le numéro pour voir la planification." : note}</div>}
    </section>
  );
}
