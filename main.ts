// Sandbox entrypoint for the make.fun entry.
//
// The sandbox only needs proof of which predicted.gg agent this entry is
// bound to, so this copies the committed PREDICTED.json receipt next to
// this file into /output/PREDICTED.json. It is deliberately boring:
// offline, no secrets, no trading — the live bot is node/bot.mjs and
// runs on the entrant's own machine.
//
// Failures are reported but never thrown: a missing receipt or an
// unwritable /output should surface as a clear log line, not a crash
// that hides which step went wrong.

const source = new URL("./PREDICTED.json", import.meta.url);
const destination = "/output/PREDICTED.json";

try {
  const receipt = await Deno.readTextFile(source);
  // Parse before copying so a corrupt receipt fails loudly here instead
  // of being handed downstream as if it were valid.
  JSON.parse(receipt);
  await Deno.mkdir("/output", { recursive: true });
  await Deno.writeTextFile(destination, receipt);
  console.log(`copied PREDICTED.json to ${destination} (${receipt.length} bytes)`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`could not copy PREDICTED.json to ${destination}: ${message}`);
}
