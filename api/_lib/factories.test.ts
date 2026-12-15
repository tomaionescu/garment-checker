import * as assert from "node:assert/strict";
import { test } from "node:test";
import type { Label } from "./label.js";
import { knownFactories, matchContributor } from "./sources.js";

type Row = [number, string, string];
const item = (name: string, id = 1, type = "Brand / Retailer"): Row => [id, name, type];
const garment = { brand: "Paper Moon", madeIn: "FR" } as Label;

test("prefixes, punctuation, accents and scripts remain distinct", () => {
    for (const [brand, other] of [
        ["Paper", "Paper Moon"], ["A&B", "A B"], ["A.B", "A&B"],
        ["Été", "Été Nord"], ["A", "A 東京"], ["A", "Aé"],
        ["M", "M +"], ["+", "+"], ["  ", "  "],
    ]) assert.equal(matchContributor(brand, [item(other)]), null);
    assert.deepEqual(matchContributor("  PAper  \t moon  ", [item("Paper Moon")]), [1, "Paper Moon"]);
    assert.deepEqual(matchContributor("E\u0301te\u0301", [item("Été")]), [1, "Été"]);
    assert.deepEqual(matchContributor("東京", [item("東京")]), [1, "東京"]);
});

test("two matching contributor IDs are ambiguous in either order", () => {
    const rows = [item("Paper Moon"), item("PAPER MOON", 2)];
    assert.equal(matchContributor("paper moon", rows), null);
    assert.equal(matchContributor("paper moon", rows.reverse()), null);
    assert.deepEqual(matchContributor("paper moon", [item("Paper Moon"), item("Paper Moon")]), [1, "Paper Moon"]);
});

test("eligible roles are whole categories", () => {
    for (const role of ["Brand Audit", "Non-Retailer", "Service Provider", "Brand Agency"]) {
        assert.equal(matchContributor("Paper", [item("Paper", 1, role)]), null);
    }
    for (const role of ["Brand", "Retailer", "Brand/Retailer", "brand / retailer"]) {
        assert.deepEqual(matchContributor("Paper", [item("Paper", 1, role)]), [1, "Paper"]);
    }
});

test("coalesce simultaneous requests, retry bad lists, and check for later name conflicts", async (t) => {
    let now = 100;
    t.mock.method(Date, "now", () => now);
    t.mock.method(console, "error", () => {});
    let lists = 0;
    const facilities: URL[] = [];
    t.mock.method(globalThis, "fetch", async (input: string) => {
        const url = new URL(input);
        if (url.pathname === "/api/contributors/") {
            lists++;
            if (lists === 1) throw new Error("simulated outage");
            if (lists === 2) return Response.json([]);
            if (lists === 3) return Response.json([["bad id", "Paper Moon", "Brand"]]);
            if (lists === 4) return Response.json([item("Paper Moon", 7)]);
            return Response.json([item("Paper Moon", 7), item("PAPER MOON", 8)]);
        }
        facilities.push(url);
        if (facilities.length === 1) return new Response(null, { status: 503 });
        return Response.json({ count: 0, features: [] });
    });
    const lookup = () => knownFactories(garment, "synthetic");
    assert.deepEqual(await knownFactories(garment, undefined), { status: "unavailable", reason: "no_token" });
    assert.equal(lists, 0);
    const first = await Promise.all([lookup(), lookup()]);
    assert.ok(first.every((v) => v.status === "unavailable"));
    assert.equal(lists, 1);
    assert.equal((await lookup()).status, "unavailable");
    assert.equal((await lookup()).status, "unavailable");
    assert.equal(facilities.length, 0);
    assert.equal((await lookup()).status, "unavailable");
    assert.deepEqual(await lookup(), { status: "ok", contributor: "Paper Moon", count: 0, sample: [] });
    assert.equal(lists, 4);
    assert.equal(facilities.length, 2);
    for (const url of facilities) {
        assert.equal(url.pathname, "/api/facilities/");
        assert.equal(url.searchParams.get("contributors"), "7");
        assert.equal(url.searchParams.get("countries"), "FR");
    }
    now += 15 * 60_000;
    const next = await Promise.all([lookup(), lookup()]);
    assert.deepEqual(next, Array(2).fill({ status: "unavailable", reason: "manual" }));
    assert.equal(lists, 5);
    assert.equal(facilities.length, 2);
});
