import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTranslatedDoc } from "../../src/lib/docsI18nRender.ts";

test("missing bundled translations fall back to English despite a legacy remote opt-in", async (t) => {
  const docsRoot = await mkdtemp(join(tmpdir(), "omniroute-local-docs-"));
  t.after(() => rm(docsRoot, { recursive: true, force: true }));
  const original = process.env.OMNIROUTE_DOCS_I18N_REMOTE;
  process.env.OMNIROUTE_DOCS_I18N_REMOTE = "true";
  t.after(() => {
    if (original === undefined) delete process.env.OMNIROUTE_DOCS_I18N_REMOTE;
    else process.env.OMNIROUTE_DOCS_I18N_REMOTE = original;
  });

  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  const slug = ["getting-started", "quick-start"];
  assert.equal(await loadTranslatedDoc(slug, "pt-BR", [], docsRoot), null);

  const mirror = join(docsRoot, "i18n", "pt-BR", "docs", slug[0]);
  await mkdir(mirror, { recursive: true });
  await writeFile(
    join(mirror, "QUICK-START.md"),
    "# Início rápido\n\nTexto local.\n\n![Imagem](https://example.test/demo.png)"
  );

  const result = await loadTranslatedDoc(slug, "pt-BR", [], docsRoot);
  assert.match(result?.html ?? "", /Texto local\./);
  assert.doesNotMatch(result?.html ?? "", /<img/);
  assert.equal(fetch.mock.callCount(), 0);
});
