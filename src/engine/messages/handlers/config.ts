import { validateConfig } from '../../../core/config/schema';
import { configRev } from '../../config-rev';
import type { Request, Response } from '../protocol';
import type { HandlerDeps } from './deps';
import { Conflict, fail, ok } from './shared';

export async function runConfig(
  req: Extract<Request, { type: `config.${string}` }>,
  deps: Pick<HandlerDeps, 'store'>,
): Promise<Response> {
  switch (req.type) {
    case 'config.get': {
      const config = await deps.store.get();
      return ok({ config, rev: configRev(config) });
    }
    case 'config.set': {
      const r = validateConfig(req.config);
      if (!r.ok) return fail('invalid config', r.errors);
      const { baseRev } = req;
      if (baseRev === undefined) {
        await deps.store.set(r.config);
        return ok(null);
      }
      // Check and write in one store update: nothing can land between them.
      try {
        await deps.store.update((cur) => {
          if (configRev(cur) !== baseRev) throw new Conflict();
          return r.config;
        });
      } catch (e) {
        if (e instanceof Conflict) return fail('conflict');
        throw e;
      }
      return ok(null);
    }
    case 'config.backups':
      return ok(await deps.store.backups());
    case 'config.restore':
      await deps.store.restore(req.at);
      return ok(null);
    case 'config.status':
      return ok(await deps.store.status());
  }
}
