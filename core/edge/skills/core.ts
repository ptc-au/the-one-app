// One Core's own skills, as `serve/skills.rs` includes them: the text of each `SKILL.md` in `core/runtime/`, which the edge's
// build reads as text (`wrangler.jsonc`'s `rules`). The UI library's (`ui`, and Solid's and `design` beneath it) are made by
// its build (`core/ui/build.js`), not kept in the repo.
import BUILDING_APPS from "../../runtime/SKILL.md";
import ADDING_APPS from "../../runtime/skills/adding-apps/SKILL.md";
import DATABASE from "../../runtime/skills/database/SKILL.md";
import ENCRYPTION from "../../runtime/skills/encryption/SKILL.md";
import PRIVACY from "../../runtime/skills/privacy/SKILL.md";
import VAULT from "../../runtime/skills/vault/SKILL.md";
import PERMISSIONS from "../../runtime/skills/permissions/SKILL.md";
import SOFT_DELETE from "../../runtime/skills/soft-delete/SKILL.md";

/** Each, by the name it's read by (its `name`, and its tool namespace's, `_meta.app`). In the order the skills are listed. */
export const CORE: Record<string, string> = {
  "building-apps": BUILDING_APPS,
  "adding-apps": ADDING_APPS,
  database: DATABASE,
  encryption: ENCRYPTION,
  vault: VAULT,
  privacy: PRIVACY,
  permissions: PERMISSIONS,
  "soft-delete": SOFT_DELETE,
};
