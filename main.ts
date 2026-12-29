// Entry point that runs inside the make.fun sandbox.
//
// All the sandbox has to verify is which predicted.gg agent this
// submission belongs to. That proof lives in PREDICTED.json, committed
// alongside this file, so the whole job here is to place a copy at
// /output/PREDICTED.json where the checker expects to find it.
//
// Nothing else happens: no network calls, no credentials, and no
// trading logic. The actual bot (node/bot.mjs) runs separately on
// the entrant's own hardware.
//
// Any problem along the way is logged and swallowed rather than
// thrown, so the output tells you exactly which step failed instead
// of dying with an unhelpful stack trace.

const receiptUrl = new URL("./PREDICTED.json", import.meta.url);
const outputPath = "/output/PREDICTED.json";

console.log("Sandbox entry: copying agent receipt to /output ...");

try {
  const contents = await Deno.readTextFile(receiptUrl);

  // Validate the JSON before writing anything out; forwarding a
  // broken receipt would just move the failure downstream.
  JSON.parse(contents);

  await Deno.mkdir("/output", { recursive: true });
  await Deno.writeTextFile(outputPath, contents);

  console.log(
    `PREDICTED.json written to ${outputPath} (${contents.length} bytes)`,
  );
} catch (err) {
  const detail = err instanceof Error ? err.message : String(err);
  console.error(`Failed to write ${outputPath}: ${detail}`);
}
