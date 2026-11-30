import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { assertAdminSession, type AdminScope } from '../admin/service.js';
import { assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import { validateBanner, type BannerInput, type BannerRow } from './model.js';

const adminFields = 'id, img_url, title, type, url, sort_order AS "sortOrder", enabled, revision';

export class HomeBanners {
  constructor(private readonly pool: pg.Pool) {}

  listPublished(scope: Scope) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      const { rows: items } = await tx.query<Pick<BannerRow, 'img_url' | 'title' | 'type' | 'url'>>(
        'SELECT img_url, title, type, url FROM home_banners WHERE enabled ORDER BY sort_order, id',
      );
      return { items };
    });
  }

  listAdmin(scope: AdminScope) {
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      const { rows: items } = await tx.query<BannerRow>(`SELECT ${adminFields} FROM home_banners ORDER BY sort_order, id`);
      return { items };
    });
  }

  save(scope: AdminScope, id: string, input: BannerInput, traceId: string) {
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      validateBanner(input);
      const values = [id, input.img_url, input.title.trim(), input.type, input.url, input.sortOrder, input.enabled];
      const creating = input.revision === 0;
      const { rows: [item] } = creating
        ? await tx.query<BannerRow>(`INSERT INTO home_banners (id, img_url, title, type, url, sort_order, enabled)
            VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING RETURNING ${adminFields}`, values)
        : await tx.query<BannerRow>(`UPDATE home_banners SET img_url=$2, title=$3, type=$4, url=$5,
            sort_order=$6, enabled=$7, revision=revision+1 WHERE id=$1 AND revision=$8 RETURNING ${adminFields}`,
          [...values, input.revision]);
      if (!item) throw new DomainError(409, 'HOME_BANNER_REVISION_CONFLICT');
      await tx.query(
        `INSERT INTO admin_audit_events (id, admin_id, action, target_id, reason, trace_id) VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), scope.adminId, creating ? 'home_banner.create' : 'home_banner.update', id,
          JSON.stringify({ revision: item.revision, enabled: item.enabled, sortOrder: item.sortOrder }), traceId],
      );
      return item;
    });
  }
}
