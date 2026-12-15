import type { Label } from "./label.js";

// Live reference sources. Each returns { status: "unavailable", reason }
// instead of throwing, so a missing token or an outage never fails the whole analysis.

export type Unavailable = { status: "unavailable"; reason: string };

// ---------------------------------------------------------------- Ecobalyse
// French government life-cycle model for textiles. The current API needs an
// account token, but the released v7.0.0 (July 2025) is still hosted and returns
// the aggregate environmental cost without one, so that release is used here.
// API reference: https://ecobalyse.beta.gouv.fr/versions/v7.0.0/#/api

const ECOBALYSE = "https://ecobalyse.beta.gouv.fr/versions/v7.0.0/api/textile/simulator";

const ECOBALYSE_MATERIAL_IDS: Record<string, string> = {
    "cotton": "ei-coton",
    "organic-cotton": "ei-coton-organic",
    // Ecobalyse splits recycled cotton by waste source; labels do not, so use post-consumer.
    "recycled-cotton": "coton-rdpc",
    "polyester": "ei-pet",
    "recycled-polyester": "ei-pet-r",
    "elastane": "elasthane",
    "nylon": "ei-pa",
    "acrylic": "ei-acrylique",
    "viscose": "ei-viscose",
    "linen": "ei-lin",
    "hemp": "ei-chanvre",
    "jute": "ei-jute-kenaf",
    "wool": "ei-laine-par-defaut",
    "polypropylene": "ei-pp",
};

// Finished-garment masses (kg) from Ecobalyse's own default examples. A label
// never states the weight, so the result is for a typical garment of that type.
const TYPICAL_MASS_KG: Record<string, number> = {
    "tshirt": 0.15, "chemise": 0.25, "pull": 0.55, "jean": 0.45, "pantalon": 0.45, "jupe": 0.3,
    "manteau": 0.95, "chaussettes": 0.04, "calecon": 0.04, "slip": 0.03, "maillot-de-bain": 0.1,
};

// Countries Ecobalyse models individually. For any other country the making
// step is left out of the query and Ecobalyse applies its default (worst case).
const ECOBALYSE_COUNTRIES = new Set(["MM", "BD", "CN", "FR", "IN", "KH", "MA", "PK", "TN", "TR", "VN"]);

export type Environment = Unavailable | {
    status: "ok";
    /** Environmental cost in impact points (lower is better). */
    ecs: number;
    massKg: number;
    countryModelled: boolean;
    webUrl: string | null;
};

// Work in exact decimal units so adding duplicates and resolving ties never depends
// on input order. Number.toString() also handles very small shares in e-notation.
function materialShares(fibres: Label["fibres"]): { id: string; share: number }[] | Unavailable {
    const invalid = { status: "unavailable", reason: "no_composition" } as const;
    if (!Array.isArray(fibres) || !fibres.length) return invalid;
    const parts = [];
    let places = 0;
    for (const fibre of fibres) {
        if (typeof fibre?.material !== "string" || !Object.hasOwn(ECOBALYSE_MATERIAL_IDS, fibre.material)) {
            return { status: "unavailable", reason: "unsupported_fibre" };
        }
        const { material, share } = fibre;
        if (!Number.isFinite(share) || share < 0 || share > 100) return invalid;
        if (share === 0) continue;
        const [digits, exponent = "0"] = share.toString().split("e");
        const [whole, fraction = ""] = digits.split(".");
        const decimals = fraction.length - Number(exponent);
        places = Math.max(places, decimals);
        parts.push({ id: ECOBALYSE_MATERIAL_IDS[material], weight: BigInt(whole + fraction), decimals });
    }

    // Merge duplicate categories before rounding. Keep the existing 99–101% tolerance.
    const weights = new Map<string, bigint>();
    let total = 0n;
    for (const { id, weight, decimals } of parts) {
        const amount = weight * 10n ** BigInt(places - decimals);
        weights.set(id, (weights.get(id) ?? 0n) + amount);
        total += amount;
    }
    const scale = 10n ** BigInt(places);
    if (total < 99n * scale || total > 101n * scale) return invalid;

    // Largest remainders minimise absolute rounding error on the 1,000-unit grid.
    // Stable material IDs settle ties. Never silently omit a positive component.
    const quotas = [...weights].map(([id, weight]) => ({
        id, units: Number(weight * 1000n / total), remainder: weight * 1000n % total,
    }));
    const byId = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;
    quotas.sort((a, b) => {
        if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
        // An equally accurate allocation that preserves a trace fibre is preferable.
        if ((a.units === 0) !== (b.units === 0)) return a.units === 0 ? -1 : 1;
        return byId(a.id, b.id);
    });
    const left = 1000 - quotas.reduce((sum, item) => sum + item.units, 0);
    for (let i = 0; i < left; i++) quotas[i].units++;
    if (quotas.some(({ units }) => units === 0)) return invalid;
    quotas.sort((a, b) => b.units - a.units || byId(a.id, b.id));
    return quotas.map(({ id, units }) => ({ id, share: units / 1000 }));
}

/** Builds the Ecobalyse query for a label, or the reason it cannot be modelled. */
export function ecobalyseQuery(label: Label): { query: object; massKg: number; countryModelled: boolean } | Unavailable {
    if (typeof label.garmentType !== "string" || !Object.hasOwn(TYPICAL_MASS_KG, label.garmentType)) {
        return { status: "unavailable", reason: "unsupported_garment" };
    }
    if (!label.readable) return { status: "unavailable", reason: "no_composition" };
    const materials = materialShares(label.fibres);
    if ("status" in materials) return materials;
    const massKg = TYPICAL_MASS_KG[label.garmentType];
    const countryModelled = !!label.madeIn && ECOBALYSE_COUNTRIES.has(label.madeIn);
    return {
        massKg,
        countryModelled,
        query: {
            mass: massKg,
            product: label.garmentType,
            materials,
            ...(countryModelled ? { countryMaking: label.madeIn } : {}),
        },
    };
}

export async function environmentalCost(label: Label): Promise<Environment> {
    const built = ecobalyseQuery(label);
    if ("status" in built) return built;
    try {
        const res = await fetch(ECOBALYSE, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(built.query),
            signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) throw new Error(`Ecobalyse responded ${res.status}: ${await res.text()}`);
        const body = await res.json() as { impacts?: { ecs?: number }; webUrl?: string };
        if (typeof body.impacts?.ecs !== "number") throw new Error("Ecobalyse response has no ecs impact");
        return {
            status: "ok",
            ecs: Math.round(body.impacts.ecs),
            massKg: built.massKg,
            countryModelled: built.countryModelled,
            webUrl: body.webUrl ?? null,
        };
    } catch (error) {
        console.error("Ecobalyse lookup failed", error);
        return { status: "unavailable", reason: "error" };
    }
}

// ---------------------------------------------------------- Open Supply Hub
// Open registry of production facilities, contributed by brands and auditors.
// API reference: https://opensupplyhub.org/api/docs/

export type Factories = Unavailable | {
    status: "ok";
    /** Contributor name from Open Supply Hub. */
    contributor: string;
    count: number;
    sample: { name: string; address: string; osId: string }[];
};

const OSH = "https://opensupplyhub.org/api";

type Contributor = [number, string, string];

// Keep punctuation, scripts and accents. An exact, unique name is the strongest
// link available here. Prefixes and similar spellings cannot establish identity.
export function matchContributor(brand: string, contributors: Contributor[]): [number, string] | null {
    const norm = (s: string) => s.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();
    const wanted = norm(brand);
    if (!/[\p{L}\p{N}]/u.test(wanted)) return null;
    let match: [number, string] | null = null;
    for (const [id, name, type] of contributors) {
        if (!/^(?:brand|retailer|brand\s*\/\s*retailer)$/i.test(type.trim()) || norm(name) !== wanted) continue;
        if (match && match[0] !== id) return null;
        if (!match || name < match[1]) match = [id, name];
    }
    return match;
}

// Coalesce concurrent list requests. A warm instance must eventually see new
// contributors and name collisions. A failed facilities query leaves this list intact.
const CONTRIBUTOR_TTL_MS = 15 * 60_000;
let contributorsCache: { rows: Promise<Contributor[]>; expires: number } | undefined;

function contributors(load: () => Promise<Contributor[]>): Promise<Contributor[]> {
    if (contributorsCache && Date.now() < contributorsCache.expires) return contributorsCache.rows;
    const rows = load().then((list) => {
        if (!Array.isArray(list) || !list.length || !list.every((entry) =>
            Array.isArray(entry) && Number.isSafeInteger(entry[0]) && entry[0] > 0 &&
            typeof entry[1] === "string" && typeof entry[2] === "string"
        )) throw new Error("Missing or malformed contributor list");
        return list;
    });
    contributorsCache = { rows, expires: Date.now() + CONTRIBUTOR_TTL_MS };
    rows.catch(() => {
        if (contributorsCache?.rows === rows) contributorsCache = undefined;
    });
    return rows;
}

/** Facilities listed for the matching contributor name in the label country. */
export async function knownFactories(label: Label, token: string | undefined): Promise<Factories> {
    if (!token) return { status: "unavailable", reason: "no_token" };
    if (!label.brand) return { status: "unavailable", reason: "no_brand" };
    if (!label.madeIn) return { status: "unavailable", reason: "no_country" };
    const get = async <T>(path: string): Promise<T> => {
        const res = await fetch(OSH + path, {
            headers: { Authorization: `Token ${token}` },
            signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) throw new Error(`Open Supply Hub responded ${res.status} for ${path}`);
        return res.json() as Promise<T>;
    };
    try {
        const rows = await contributors(() => get<Contributor[]>("/contributors/"));
        const match = matchContributor(label.brand, rows);
        // An inconclusive name match does not establish that the brand has no listings.
        if (!match) return { status: "unavailable", reason: "manual" };
        const [id, contributor] = match;
        const result = await get<{
            count: number;
            features: { properties: { name: string; address: string; os_id: string } }[];
        }>(`/facilities/?contributors=${id}&countries=${label.madeIn}&pageSize=5`);
        return {
            status: "ok",
            contributor,
            count: result.count,
            sample: result.features.map(({ properties: p }) => ({ name: p.name, address: p.address, osId: p.os_id })),
        };
    } catch (error) {
        console.error("Open Supply Hub lookup failed", error);
        return { status: "unavailable", reason: "error" };
    }
}
