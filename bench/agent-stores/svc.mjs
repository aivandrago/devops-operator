// Restate service for the bench: a virtual object per key. `claim` is "first one wins" (journaled, durable);
// `has` is a shared (read-only, concurrent) handler. This is how an agent step claim looks in Restate.
import * as restate from "@restatedev/restate-sdk";

const claim = restate.object({
  name: "claim",
  handlers: {
    claim: async (ctx, owner) => {
      if ((await ctx.get("o")) != null) return false;
      ctx.set("o", owner ?? "x");
      return true;
    },
    has: restate.handlers.object.shared(async (ctx) => (await ctx.get("o")) != null),
  },
});

if (restate.serve) restate.serve({ services: [claim], port: 9080 });
else restate.endpoint().bind(claim).listen(9080);
