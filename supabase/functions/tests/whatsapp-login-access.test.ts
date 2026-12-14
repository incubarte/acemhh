import { assertEquals } from "jsr:@std/assert";
import { canLogIn } from "../whatsapp-webhook/access.ts";

Deno.test("link al dashboard: sólo para WHEEL o ROOT", () => {
    assertEquals(canLogIn(["WHEEL"]), true);
    assertEquals(canLogIn(["ROOT"]), true);
    assertEquals(canLogIn(["OTRO", "ROOT"]), true);
    // Estar en users sin un grupo del dashboard no alcanza.
    assertEquals(canLogIn([]), false);
    assertEquals(canLogIn(null), false);
    assertEquals(canLogIn(["wheel"]), false);
});
