/**
 * CLI for the email finder arm.
 *   npx tsx scripts/find-email.ts <linkedin-url> [more...]
 *   npx tsx scripts/find-email.ts --name "Jane Doe" --company Acme [--domain acme.io]
 * Prints one JSON line per person. Uses API keys from env only if set.
 */
import { defaultEmailFinderDeps, findEmail, type FindEmailRequest } from "../src/lib/ember/email-finder";

async function main() {
  const args = process.argv.slice(2);
  const reqs: FindEmailRequest[] = [];
  const flag = (n: string) => {
    const i = args.indexOf(`--${n}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (flag("name")) reqs.push({ name: flag("name"), company: flag("company"), domain: flag("domain") });
  // Each arg: "<linkedin>" or "<linkedin>|<name>|<company>[|<domain>]"
  else
    for (const a of args) {
      const [linkedin, name, company, domain] = a.split("|").map((x) => x.trim() || undefined);
      reqs.push({ linkedin, name, company, domain });
    }
  if (!reqs.length) {
    console.error("usage: find-email <linkedin-url>... | --name N --company C [--domain D]");
    process.exit(2);
  }
  const deps = defaultEmailFinderDeps(process.env);
  for (const r of reqs) {
    const t0 = Date.now();
    try {
      const out = await findEmail(r, deps);
      console.log(JSON.stringify({ input: r, ms: Date.now() - t0, ...out }));
    } catch (err) {
      console.log(JSON.stringify({ input: r, error: err instanceof Error ? err.message : String(err) }));
    }
  }
}
main();
