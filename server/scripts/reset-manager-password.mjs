#!/usr/bin/env node
/**
 * Installer tool: set a manager's password, found by name, when they forgot it or never had one
 * (M2; the developer console replaces this in M4). Also clears a password lock.
 *
 *   PowerShell:  $env:INSTALLER_SECRET = "<secret>"
 *                npm run reset-manager-password -- --api https://api.example.com --venue v-abc123 --name "Meron"
 *
 * The password is typed at a prompt, so it does not end up in your shell history. Rule: 8 to 128
 * characters with a letter, a number and a symbol. Tell it to the manager in person.
 */
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { api: { type: "string" }, venue: { type: "string" }, name: { type: "string" } } });
const missing = ["api", "venue", "name"].filter((k) => !values[k]);
const secret = process.env.INSTALLER_SECRET;
if (missing.length > 0 || !secret) {
  console.error(`Missing: ${[...missing.map((m) => `--${m}`), ...(secret ? [] : ["INSTALLER_SECRET env var"])].join(", ")}`);
  console.error('Example: npm run reset-manager-password -- --api https://api.example.com --venue v-abc123 --name "Meron"');
  process.exit(1);
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
const password = await rl.question(`New password for ${values.name} (8+ characters, a letter, a number and a symbol): `);
rl.close();

const response = await fetch(new URL(`/installer/venues/${encodeURIComponent(values.venue)}/managers/password`, values.api), {
  method: "POST",
  headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
  body: JSON.stringify({ name: values.name, password }),
});
const body = await response.json().catch(() => ({}));
const reasons = {
  NOT_FOUND: `No active manager called "${values.name}" in that café (check the name and the venue id).`,
  AMBIGUOUS_NAME: `More than one manager is called "${values.name}".`,
  INVALID_PASSWORD: "The password needs 8 to 128 characters, with a letter, a number and a symbol.",
  UNAUTHORIZED: "The INSTALLER_SECRET is not right.",
};
if (response.status !== 200) {
  console.error(`Failed (HTTP ${response.status}): ${reasons[body.error] ?? JSON.stringify(body)}`);
  process.exit(1);
}
console.log(`Password set for ${values.name}. They can open Management in the app with it.`);
