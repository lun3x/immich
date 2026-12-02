import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import {
  StackAppendDto,
  StackCreateDto,
  StackResponseDto,
  StackSearchDto,
  StackUpdateDto,
  mapStack,
} from 'src/dtos/stack.dto.js';
import { Permission } from 'src/enum.js';
import { Resource } from 'src/resource-paths.js';
import { BaseService } from 'src/services/base.service.js';
import { findOrFail } from 'src/utils/misc.js';
import { UUIDAssetIDParamDto } from 'src/validation.js';

@Injectable()
export class StackService extends BaseService {
  async search(auth: AuthDto, dto: StackSearchDto): Promise<StackResponseDto[]> {
    const stacks = await this.stackRepository.search({
      ownerId: auth.user.id,
      primaryAssetId: dto.primaryAssetId,
    });

    return stacks.map((stack) => mapStack(stack, { auth }));
  }

  async create(auth: AuthDto, dto: StackCreateDto): Promise<StackResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: dto.assetIds });

    if (dto.allowMerge === false) {
      if (dto.assetIds.length !== 2 || new Set(dto.assetIds).size !== 2) {
        throw new BadRequestException('Non-merging stacks require two distinct assets');
      }

      const result = await this.stackRepository.createWithoutMerging(
        { ownerId: auth.user.id },
        [dto.assetIds[0], dto.assetIds[1]],
        dto.requestedStackId,
      );
      if (result.status === 'conflict') {
        throw new ConflictException('Assets are unavailable or already belong to another stack');
      }

      if (result.status === 'created') {
        this.resourceRepository.send({ userIds: [auth.user.id], changed: [Resource.stacks()] });
        await this.eventRepository.emit('StackCreate', { stackId: result.stack.id, userId: auth.user.id });
      }

      return mapStack(result.stack, { auth });
    }

    if (dto.requestedStackId) {
      throw new BadRequestException('A requested stack ID requires non-merging creation');
    }
    const stack = await this.stackRepository.create({ ownerId: auth.user.id }, dto.assetIds);
    this.resourceRepository.send({ userIds: [auth.user.id], changed: [Resource.stacks()] });

    await this.eventRepository.emit('StackCreate', { stackId: stack.id, userId: auth.user.id });

    return mapStack(stack, { auth });
  }

  async append(auth: AuthDto, id: string, dto: StackAppendDto): Promise<StackResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [dto.assetId] });
    const expected = new Set(dto.expectedAssetIds);
    if (
      expected.size !== dto.expectedAssetIds.length ||
      !expected.has(dto.expectedPrimaryAssetId) ||
      expected.has(dto.assetId)
    ) {
      throw new BadRequestException('Invalid expected stack members');
    }

    const result = await this.stackRepository.append(auth.user.id, id, dto);
    if (result.status === 'conflict') {
      throw new ConflictException('The stack or asset membership changed');
    }
    if (result.status === 'updated') {
      this.resourceRepository.send({ userIds: [auth.user.id], changed: [Resource.stack({ id })] });
      await this.eventRepository.emit('StackUpdate', { stackId: id, userId: auth.user.id });
    }
    return mapStack(result.stack, { auth });
  }

  async get(auth: AuthDto, id: string): Promise<StackResponseDto> {
    await this.requireAccess({ auth, permission: Permission.StackRead, ids: [id] });
    const stack = await this.findOrFail(id);
    return mapStack(stack, { auth });
  }

  async update(auth: AuthDto, id: string, dto: StackUpdateDto): Promise<StackResponseDto> {
    await this.requireAccess({ auth, permission: Permission.StackUpdate, ids: [id] });
    const stack = await this.findOrFail(id);
    if (dto.primaryAssetId && stack.assets.every(({ id }) => id !== dto.primaryAssetId)) {
      throw new BadRequestException('Primary asset must be in the stack');
    }

    const updatedStack = await this.stackRepository.update(id, { id, primaryAssetId: dto.primaryAssetId });
    this.resourceRepository.send({ userIds: [auth.user.id], changed: [Resource.stack({ id })] });

    await this.eventRepository.emit('StackUpdate', { stackId: id, userId: auth.user.id });

    return mapStack(updatedStack, { auth });
  }

  async delete(auth: AuthDto, id: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.StackDelete, ids: [id] });
    await this.stackRepository.delete(id);
    this.resourceRepository.send({ userIds: [auth.user.id], deleted: [Resource.stack({ id })] });
    await this.eventRepository.emit('StackDelete', { stackId: id, userId: auth.user.id });
  }

  async deleteAll(auth: AuthDto, dto: BulkIdsDto): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.StackDelete, ids: dto.ids });
    await this.stackRepository.deleteAll(dto.ids);
    this.resourceRepository.send({ userIds: [auth.user.id], deleted: dto.ids.map((id) => Resource.stack({ id })) });
    await this.eventRepository.emit('StackDeleteAll', { stackIds: dto.ids, userId: auth.user.id });
  }

  async removeAsset(auth: AuthDto, dto: UUIDAssetIDParamDto): Promise<void> {
    const { id: stackId, assetId } = dto;
    await this.requireAccess({ auth, permission: Permission.StackUpdate, ids: [stackId] });

    const stack = await this.stackRepository.getForAssetRemoval(assetId);

    if (!stack?.id || stack.id !== stackId) {
      throw new BadRequestException('Asset not in stack');
    }

    if (stack.primaryAssetId === assetId) {
      throw new BadRequestException("Cannot remove stack's primary asset");
    }

    await this.assetRepository.update({ id: assetId, stackId: null });
    this.resourceRepository.send({ userIds: [auth.user.id], changed: [Resource.stack({ id: stackId })] });
    await this.eventRepository.emit('StackUpdate', { stackId, userId: auth.user.id });
  }

  private findOrFail(id: string) {
    return findOrFail(() => this.stackRepository.getById(id), 'Asset stack');
  }
}
