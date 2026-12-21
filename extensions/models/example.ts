/**
 * @puddleworks/puddle-template — placeholder model that ships with the template
 *
 * It exists so a repo made from the template passes `make test` and a publish
 * dry run before anyone has written anything. draft-build (or the builder)
 * replaces it with the puddle's real extension.
 *
 * Output: a `greeting` resource holding the name, the message and the time.
 *
 * @module
 */
import { z } from "npm:zod@4";

/** A name with at least one character that isn't a space. */
const Name = z.string().regex(/\S/, "The name must not be empty.");

/** The placeholder takes no settings; any setting given is refused. */
export const GlobalArgsSchema = z.object({}).strict();
/** The settings of one model instance (none). */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Arguments for `greet`. */
export const GreetArgsSchema = z.object({
  name: Name.default("world").describe("Who to greet."),
}).strict();
/** The arguments `greet` accepts. */
export type GreetArgs = z.infer<typeof GreetArgsSchema>;

/** What one `greet` stores. */
export const GreetingSchema = z.object({
  /** The name as given. */
  name: Name,
  /** The greeting. */
  message: z.string().min(1),
  /** When the greeting was made. */
  greetedAt: z.iso.datetime(),
}).strict();
/** The stored result of one `greet`. */
export type Greeting = z.infer<typeof GreetingSchema>;

/** Greets `args.name`, stamped `now`. */
export function greet(args: GreetArgs, now: Date): Greeting {
  if (!args.name.trim()) throw new Error("The name must not be empty.");
  return {
    name: args.name,
    message: `Hello, ${args.name}`,
    greetedAt: now.toISOString(),
  };
}

interface MethodContext {
  globalArgs: GlobalArgs;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  logger: { info: (msg: string, props: Record<string, unknown>) => void };
}

/** The model type: one `greet` method that stores its answer as `greeting`. */
export const model = {
  type: "@puddleworks/puddle-template",
  version: "2026.12.18.1",
  upgrades: [
    {
      toVersion: "2026.12.18.1",
      description:
        "greet refuses an argument it doesn't know (such as a misspelled name) and a blank name before running, instead of ignoring the one and failing on the other. No settings changed.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    greeting: {
      description: "The last greeting.",
      schema: GreetingSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    greet: {
      description: "Greet a name.",
      arguments: GreetArgsSchema,
      execute: async (args: GreetArgs, context: MethodContext) => {
        context.logger.info("Greeting {name}", { name: args.name });
        const greeting = greet(args, new Date());
        const handle = await context.writeResource(
          "greeting",
          "greeting",
          greeting,
        );
        context.logger.info("Stored {message}", { message: greeting.message });
        return { dataHandles: [handle] };
      },
    },
  },
};
