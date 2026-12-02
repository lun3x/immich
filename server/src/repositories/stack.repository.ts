import { Injectable } from '@nestjs/common';
import type { ExpressionBuilder, Insertable, Kysely, Transaction, Updateable } from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import { Stack, columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { DB } from 'src/schema/index.js';
import { StackTable } from 'src/schema/tables/stack.table.js';
import { asUuid, withDefaultVisibility } from 'src/utils/database.js';

export interface StackSearch {
  ownerId: string;
  primaryAssetId?: string;
}

type GuardedStackResult = { status: 'created' | 'updated' | 'existing'; stack: Stack } | { status: 'conflict' };
type StackOwner = Pick<Insertable<StackTable>, 'ownerId'>;

interface StackAppend {
  assetId: string;
  expectedPrimaryAssetId: string;
  expectedAssetIds: string[];
}

const withAssets = (eb: ExpressionBuilder<DB, 'stack'>, withTags = false, includePendingExif = false) => {
  const assets = eb.selectFrom('asset').selectAll('asset');
  const exif = (eb: ExpressionBuilder<DB, 'stack' | 'asset'>) =>
    eb.selectFrom('asset_exif').select(columns.exif).whereRef('asset_exif.assetId', '=', 'asset.id').as('exifInfo');
  const withExif = includePendingExif
    ? assets.leftJoinLateral(exif, (join) => join.onTrue())
    : assets.innerJoinLateral(exif, (join) => join.onTrue());

  return jsonArrayFrom(
    withExif
      .$if(withTags, (eb) =>
        eb.select((eb) =>
          jsonArrayFrom(
            eb
              .selectFrom('tag')
              .select(columns.tag)
              .innerJoin('tag_asset', 'tag.id', 'tag_asset.tagId')
              .whereRef('tag_asset.assetId', '=', 'asset.id'),
          ).as('tags'),
        ),
      )
      .select((eb) => eb.fn.toJson('exifInfo').$castTo<Stack['assets'][number]['exifInfo']>().as('exifInfo'))
      .where('asset.deletedAt', 'is', null)
      .whereRef('asset.stackId', '=', 'stack.id')
      .$call(withDefaultVisibility)
      .orderBy('asset.fileCreatedAt', 'asc'),
  ).as('assets');
};

@Injectable()
export class StackRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  private lockAssets(tx: Transaction<DB>, assetIds: string[]) {
    return tx
      .selectFrom('asset')
      .select(['id', 'ownerId', 'deletedAt', 'stackId'])
      .where('id', 'in', assetIds)
      .orderBy('id')
      .forUpdate()
      .execute();
  }

  private readStack(tx: Transaction<DB>, ownerId: string, stackId: string, includePendingExif = true) {
    return tx
      .selectFrom('stack')
      .selectAll('stack')
      .select((eb) => withAssets(eb, false, includePendingExif))
      .where('id', '=', stackId)
      .where('ownerId', '=', ownerId);
  }

  private assignAssets(tx: Transaction<DB>, stackId: string, assetIds: string[]) {
    return tx.updateTable('asset').set({ stackId, updatedAt: new Date() }).where('id', 'in', assetIds).execute();
  }

  private async insertStack(
    tx: Transaction<DB>,
    entity: Insertable<StackTable>,
    assetIds: string[],
    includePendingExif = true,
  ) {
    const inserted = await tx
      .insertInto('stack')
      .values(entity)
      .onConflict((conflict) => conflict.column('id').doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!inserted) {
      return;
    }
    await this.assignAssets(tx, inserted.id, assetIds);
    return this.readStack(tx, entity.ownerId, inserted.id, includePendingExif).executeTakeFirstOrThrow();
  }

  async createWithoutMerging(
    entity: StackOwner,
    assetIds: [string, string],
    requestedStackId?: string,
  ): Promise<GuardedStackResult> {
    return this.db.transaction().execute(async (tx) => {
      const assets = await this.lockAssets(tx, assetIds);
      if (assets.length !== 2 || assets.some((asset) => asset.ownerId !== entity.ownerId || asset.deletedAt)) {
        return { status: 'conflict' };
      }

      const stackId = assets[0].stackId;
      if (stackId || assets[1].stackId) {
        if (!stackId || stackId !== assets[1].stackId) {
          return { status: 'conflict' };
        }
        const stack = await this.readStack(tx, entity.ownerId, stackId).executeTakeFirst();
        return stack ? { status: 'existing', stack } : { status: 'conflict' };
      }

      const stack = await this.insertStack(
        tx,
        { ...entity, id: requestedStackId, primaryAssetId: assetIds[0] },
        assetIds,
      );
      return stack ? { status: 'created', stack } : { status: 'conflict' };
    });
  }

  async append(ownerId: string, stackId: string, dto: StackAppend): Promise<GuardedStackResult> {
    return this.db.transaction().execute(async (tx) => {
      const stack = await tx
        .selectFrom('stack')
        .select('primaryAssetId')
        .where('id', '=', stackId)
        .where('ownerId', '=', ownerId)
        .forUpdate()
        .executeTakeFirst();
      if (!stack) {
        return { status: 'conflict' };
      }

      const ids = [...dto.expectedAssetIds, dto.assetId];
      const assets = await this.lockAssets(tx, ids);
      if (assets.length !== ids.length || assets.some((asset) => asset.ownerId !== ownerId || asset.deletedAt)) {
        return { status: 'conflict' };
      }

      const edit = assets.find(({ id }) => id === dto.assetId)!;
      const isRetry = edit.stackId === stackId && stack.primaryAssetId === edit.id;
      const existingMembers = await tx
        .selectFrom('asset')
        .select('id')
        .where('stackId', '=', stackId)
        .where('deletedAt', 'is', null)
        .execute();
      if (
        existingMembers.length !== dto.expectedAssetIds.length + Number(isRetry) ||
        assets.some((asset) => asset.id !== edit.id && asset.stackId !== stackId)
      ) {
        return { status: 'conflict' };
      }
      if (isRetry) {
        return { status: 'existing', stack: await this.readStack(tx, ownerId, stackId).executeTakeFirstOrThrow() };
      }
      if (edit.stackId !== null || stack.primaryAssetId !== dto.expectedPrimaryAssetId) {
        return { status: 'conflict' };
      }

      await this.assignAssets(tx, stackId, [edit.id]);
      await tx.updateTable('stack').set({ primaryAssetId: edit.id }).where('id', '=', stackId).execute();
      return { status: 'updated', stack: await this.readStack(tx, ownerId, stackId).executeTakeFirstOrThrow() };
    });
  }

  @GenerateSql({ params: [{ ownerId: DummyValue.UUID }] })
  search(query: StackSearch) {
    return this.db
      .selectFrom('stack')
      .selectAll('stack')
      .select(withAssets)
      .where('stack.ownerId', '=', query.ownerId)
      .$if(!!query.primaryAssetId, (eb) => eb.where('stack.primaryAssetId', '=', query.primaryAssetId!))
      .execute();
  }

  async create(entity: StackOwner, assetIds: string[]) {
    return this.db.transaction().execute(async (tx) => {
      const stacks = await tx
        .selectFrom('stack')
        .where('stack.ownerId', '=', entity.ownerId)
        .where('stack.primaryAssetId', 'in', assetIds)
        .select('stack.id')
        .select((eb) =>
          jsonArrayFrom(
            eb
              .selectFrom('asset')
              .select('asset.id')
              .whereRef('asset.stackId', '=', 'stack.id')
              .where('asset.deletedAt', 'is', null),
          ).as('assets'),
        )
        .execute();

      const uniqueIds = new Set<string>(assetIds);

      // children
      for (const stack of stacks) {
        if (stack.assets && stack.assets.length > 0) {
          for (const asset of stack.assets) {
            uniqueIds.add(asset.id);
          }
        }
      }

      if (stacks.length > 0) {
        await tx
          .deleteFrom('stack')
          .where(
            'id',
            'in',
            stacks.map((stack) => stack.id),
          )
          .execute();
      }

      const stack = await this.insertStack(tx, { ...entity, primaryAssetId: assetIds[0] }, [...uniqueIds], false);
      if (!stack) {
        throw new Error('Generated stack ID already exists');
      }
      return stack;
    });
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async delete(id: string): Promise<void> {
    await this.db.deleteFrom('stack').where('id', '=', asUuid(id)).execute();
  }

  async deleteAll(ids: string[]): Promise<void> {
    await this.db.deleteFrom('stack').where('id', 'in', ids).execute();
  }

  update(id: string, entity: Updateable<StackTable>) {
    return this.db
      .updateTable('stack')
      .set(entity)
      .where('id', '=', asUuid(id))
      .returningAll('stack')
      .returning((eb) => withAssets(eb, true))
      .executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getById(id: string) {
    return this.db
      .selectFrom('stack')
      .selectAll()
      .select((eb) => withAssets(eb, true))
      .where('id', '=', asUuid(id))
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  getForAssetRemoval(assetId: string) {
    return this.db
      .selectFrom('asset')
      .leftJoin('stack', 'stack.id', 'asset.stackId')
      .select(['stackId as id', 'stack.primaryAssetId'])
      .where('asset.id', '=', assetId)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [{ sourceId: DummyValue.UUID, targetId: DummyValue.UUID }] })
  merge({ sourceId, targetId }: { sourceId: string; targetId: string }) {
    return this.db.updateTable('asset').set({ stackId: targetId }).where('asset.stackId', '=', sourceId).execute();
  }
}
