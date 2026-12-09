/**
 * Apply pending migrations and exit (non-zero on failure).
 *
 * Used as Railway's pre-deploy command (railway.json), so a new release only goes live after its
 * migrations succeeded, and the web process does not spawn the Prisma CLI on every boot.
 * Same logic as the boot-time path: auto-resolves safe failed migrations (P3009) and runs the
 * one-off balance recompute hook.
 *
 * Usage: npm run db:deploy:safe   (after npm run build)
 */
import 'dotenv/config';

// A proxy-mode deploy owns no database (the target does), and its old one may be read-only.
if (process.env.PROXY_TARGET) {
  console.log('⏭️  PROXY_TARGET is set: skipping migrations');
  process.exit(0);
}

import('./migrations.js')
  .then(({ runMigrations }) => runMigrations())
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('❌ Pre-deploy migrations failed:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
