import { pages, posts, reachable, site, words } from "./content.js";

try {
  site();
  words();
  reachable();
  console.log(`Checked: ${posts().length} stories and ${pages().length} pages.`);
} catch (e) {
  console.error(`\nThis has to be mended before the site can go up:\n${e.message}\n`);
  process.exit(1);
}
