import * as assert from "node:assert/strict";
import { test } from "node:test";
import type { Label } from "./label.js";
import { ecobalyseQuery, environmentalCost } from "./sources.js";

type Ingredient = [Label["fibres"][number]["material"], number];
const sample = (...parts: Ingredient[]) => ({
    readable: true, garmentType: "tshirt", madeIn: "FR",
    fibres: parts.map(([material, share]) => ({ name: material ?? "Unknown", material, share })),
} as Label);

function result(label: Label) {
    const built = ecobalyseQuery(label);
    assert.ok(!("status" in built));
    return (built.query as { materials: { id: string; share: number }[] }).materials;
}

test("shares fill exactly 1,000 units and ties use the material ID", () => {
    const expected = [
        { id: "ei-coton", share: 0.334 },
        { id: "ei-pet", share: 0.333 },
        { id: "elasthane", share: 0.333 },
    ];
    const label = sample(["polyester", 33], ["elastane", 33], ["cotton", 33]);
    assert.deepEqual(result(label), expected);
    assert.deepEqual(result({ ...label, fibres: [...label.fibres].reverse() }), expected);
    assert.deepEqual(result(sample(["cotton", 32.8], ["elastane", 33], ["polyester", 33], ["cotton", 0.2])), expected);
});

test("accepts inclusive limits and preserves already representable ratios", () => {
    assert.deepEqual(result(sample(["cotton", 99], ["polyester", 0])), [{ id: "ei-coton", share: 1 }]);
    assert.deepEqual(result(sample(["cotton", 50.5], ["polyester", 50.5])), [
        { id: "ei-coton", share: 0.5 }, { id: "ei-pet", share: 0.5 },
    ]);
    assert.deepEqual(result(sample(["cotton", 97.9], ["polyester", 1.1], ["wool", 1])), [
        { id: "ei-coton", share: 0.979 }, { id: "ei-pet", share: 0.011 },
        { id: "ei-laine-par-defaut", share: 0.01 },
    ]);
});

test("aggregate tiny duplicate shares before rounding, without mutating the label", () => {
    const label = sample(["cotton", 99.94], ["polyester", 0.03], ["polyester", 0.03]);
    const before = structuredClone(label);
    assert.deepEqual(result(label), [{ id: "ei-coton", share: 0.999 }, { id: "ei-pet", share: 0.001 }]);
    assert.deepEqual(label, before);
    // Either rounding minimises the error. Keep the positive component regardless of ID.
    assert.deepEqual(result(sample(["cotton", 99.95], ["polyester", 0.05])), [
        { id: "ei-coton", share: 0.999 }, { id: "ei-pet", share: 0.001 },
    ]);
    assert.deepEqual(result(sample(["cotton", 0.05], ["polyester", 99.95])), [
        { id: "ei-pet", share: 0.999 }, { id: "ei-coton", share: 0.001 },
    ]);
});

test("unsupported, invalid and unrepresentable inputs never call the simulator", async (t) => {
    const transport = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected request"); });
    const good = sample(["cotton", 100]);
    for (const bad of [
        { ...good, readable: false }, { ...good, garmentType: "constructor" } as unknown as Label,
        sample(["toString" as "cotton", 100]), sample(["silk" as "cotton", 100]), sample([null, 100]),
        sample(["cotton", 50], ["wool", 48.999999999]), sample(["cotton", 51], ["wool", 50.000000001]),
        sample(["cotton", 100.1]), sample(["cotton", 100], ["wool", -1]),
        sample(["wool", NaN]), sample(["wool", Infinity]), sample(["cotton", "100" as unknown as number]),
        sample(["cotton", 99.96], ["wool", 0.04]), sample(["cotton", 100], ["wool", Number.MIN_VALUE]),
    ]) {
        assert.equal((await environmentalCost(bad)).status, "unavailable");
    }
    assert.equal(transport.mock.callCount(), 0);
});

test("the actual JSON request retains material units and modelled country", async (t) => {
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit) => {
        calls.push(String(init.body));
        return Response.json({ impacts: { ecs: 21.3 } });
    });
    const analysis = await environmentalCost(sample(["polyester", 33], ["elastane", 33], ["cotton", 33]));
    assert.equal(analysis.status, "ok");
    assert.equal(calls.length, 1);
    const sent = JSON.parse(calls[0]);
    assert.equal(sent.countryMaking, "FR");
    assert.deepEqual(sent.materials.map(({ share }: { share: number }) => share * 1000), [334, 333, 333]);
});
