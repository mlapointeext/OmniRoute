import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getTranslations } from "next-intl/server";
import { PageHeader } from "@omniroute/ui-kit/page-header";
import { getLatestChangelogMarkdown } from "@/shared/utils/releaseNotes";
import ChangelogViewer from "./components/ChangelogViewer";

export default async function ChangelogPage() {
  const [t, changelog] = await Promise.all([
    getTranslations("changelogPage"),
    readFile(join(process.cwd(), "CHANGELOG.md"), "utf8").catch(() => ""),
  ]);

  return (
    <div className="space-y-6">
      <PageHeader compact title={t("title")} description={t("description")} />
      <ChangelogViewer markdown={getLatestChangelogMarkdown(changelog, 10)} />
    </div>
  );
}
