/**
 * Tests for the placeholder model that ships with the puddle template.
 *
 * Run with: make test
 */
import { assertEquals, assertThrows } from "jsr:@std/assert@1";
import {
  GlobalArgsSchema,
  greet,
  GreetArgsSchema,
  GreetingSchema,
  model,
} from "./example.ts";

Deno.test("model type is the template placeholder", () => {
  assertEquals(model.type, "@puddleworks/puddle-template");
});

Deno.test("greet greets the given name", () => {
  const greeting = greet({ name: "Ada" }, new Date("2026-01-02T03:04:05Z"));
  assertEquals(greeting, {
    name: "Ada",
    message: "Hello, Ada",
    greetedAt: "2026-01-02T03:04:05.000Z",
  });
});

Deno.test("greet rejects an empty name", () => {
  assertThrows(
    () => greet({ name: "  " }, new Date()),
    Error,
    "must not be empty",
  );
});

Deno.test("the greet method stores one greeting resource", async () => {
  const written: Array<{ spec: string; name: string; data: unknown }> = [];
  const result = await model.methods.greet.execute(
    { name: "Ada" },
    {
      globalArgs: {},
      writeResource: (spec, name, data) => {
        written.push({ spec, name, data });
        return Promise.resolve({ name });
      },
      logger: { info: () => {} },
    },
  );
  assertEquals(written.length, 1);
  assertEquals(written[0].spec, "greeting");
  assertEquals(result.dataHandles.length, 1);
});

// The schemas say the whole contract, so a template copy starts strict.
Deno.test("greet's arguments refuse unknown keys and a blank name", () => {
  assertEquals(GreetArgsSchema.parse({}), { name: "world" });
  assertEquals(GreetArgsSchema.parse({ name: " Ada " }), { name: " Ada " });
  for (const bad of [{ nmae: "Ada" }, { name: "" }, { name: " \t" }]) {
    assertEquals(GreetArgsSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assertEquals(GlobalArgsSchema.safeParse({ extra: 1 }).success, false);
});

Deno.test("what greet stores fits the greeting schema, and nothing else does", () => {
  const greeting = greet({ name: "Ada" }, new Date("2026-01-02T03:04:05Z"));
  assertEquals(GreetingSchema.parse(greeting), greeting);
  assertEquals(GreetingSchema.safeParse({ ...greeting, extra: 1 }).success, false);
  assertEquals(GreetingSchema.safeParse({ ...greeting, name: " " }).success, false);
});

Deno.test("the last upgrade reaches the model's version", () => {
  assertEquals(model.upgrades.at(-1)?.toVersion, model.version);
});
