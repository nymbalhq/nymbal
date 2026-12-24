import { defineCommand } from 'citty'
import { exitOnConfigError } from '../utils/config-error.js'
import { loadProject } from '../utils/project.js'
import { createPlatform, resolveChoice, resolvePrimitives, runSeed } from '@nymbalhq/platform'
import { getCliVersion } from '../utils/version.js'
import { migrateProject } from './migrate.js'

export const seedCommand = defineCommand({
  meta: { name: 'seed', description: 'Re-seed demo content (products, categories)' },
  args: {
    localImages: {
      type: 'boolean',
      // citty registers the camelCase key only; the alias maps the kebab flag onto it (see `dev --api-only`).
      alias: 'local-images',
      description:
        "Write the product images through the store's media slot instead of linking a placeholder host",
      default: false,
    },
    mediaRoot: {
      type: 'string',
      alias: 'media-root',
      description: 'Where local-fs media is written (default: public/imported-media)',
    },
  },
  async run({ args }) {
    const { config, projectRoot } = await loadProject()
    // A fresh project has no tables yet; `nymbal dev` migrates before it seeds, and so does this.
    await migrateProject(config, projectRoot)
    const mediaRoot =
      typeof args.mediaRoot === 'string' && args.mediaRoot !== '' ? args.mediaRoot : undefined
    const platform = createPlatform(
      config,
      await resolvePrimitives(config, mediaRoot === undefined ? {} : { mediaRoot }),
    )
    try {
      const result = await runSeed({
        config,
        commandStore: platform.commandStore,
        documentStore: platform.documentStore,
        eventBus: platform.eventBus,
        logger: platform.logger,
        version: getCliVersion(),
        ...(args.localImages && { media: platform.media }),
      }).catch(exitOnConfigError)
      // eslint-disable-next-line no-console
      console.log(
        !result.alreadySeeded
          ? `✓ seeded ${result.products} products across ${result.categories} categories`
          : result.live
            ? "✓ demo content already present, nothing to seed; the admin's password was not changed: change it while signed in as the admin, on the storefront's /account/profile"
            : '✓ demo content already present, nothing to seed',
      )
      // Seed fills only the native index; a package's index is filled by a replay.
      const search = config.commerce.search
      if (!result.alreadySeeded && resolveChoice('search', search).kind === 'package') {
        // eslint-disable-next-line no-console
        console.log(`search: run \`nymbal replay --to search\` to fill ${search.provider}`)
      }
    } finally {
      await platform.close()
    }
  },
})
