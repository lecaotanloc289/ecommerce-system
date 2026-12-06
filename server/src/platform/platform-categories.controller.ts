import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiNoContentResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { PlatformCategory, PlatformCategoryList } from '@repo/core';
import { ZodResponse } from 'nestjs-zod';
import type { AuthUser } from '../auth/auth.schemas';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlatformRoleGuard } from '../auth/guards/platform-role.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Idempotent } from '../common/idempotency/idempotent.decorator';
import { BEARER_AUTH } from '../openapi/openapi';
import {
  PlatformCategoryCreateDto,
  PlatformCategoryDto,
  PlatformCategoryListDto,
  PlatformCategoryMoveDto,
  PlatformCategoryParamsDto,
  PlatformCategoryUpdateDto,
} from './platform.dto';
import { IDEMPOTENCY_HEADER } from './platform.headers';
import { PlatformCategoriesService } from './platform-categories.service';

/** Category tree management (plan 2026-11-30 T11.3). Reads: staff + admin; writes: admin only. */
@ApiTags('platform')
@ApiBearerAuth(BEARER_AUTH)
@Controller('platform/categories')
@UseGuards(JwtAuthGuard, RolesGuard, PlatformRoleGuard)
export class PlatformCategoriesController {
  constructor(private readonly categories: PlatformCategoriesService) {}

  @ApiOperation({
    summary: 'Every category incl. archived ones (parents first, siblings by sortOrder)',
  })
  @ZodResponse({ status: 200, description: 'All categories', type: PlatformCategoryListDto })
  @Get()
  @Roles('PLATFORM_STAFF', 'PLATFORM_ADMIN')
  list(): Promise<PlatformCategoryList> {
    return this.categories.list();
  }

  @ApiOperation({
    summary: 'Create a category (admin)',
    description:
      'vi + en name and slug (slug unique per locale → 409 `common.error.conflict {field: slug, ' +
      'locale}`), optional commission override; placed last under `parentId`. Unknown parent → ' +
      '404 `category.error.not-found`; archived parent → 409 `category.error.archived`.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 201, description: 'The category', type: PlatformCategoryDto })
  @Post()
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  create(
    @CurrentUser() user: AuthUser,
    @Body() body: PlatformCategoryCreateDto,
  ): Promise<PlatformCategory> {
    return this.categories.create(user.id, body);
  }

  @ApiOperation({ summary: 'Replace the translations and commission override (admin)' })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The category', type: PlatformCategoryDto })
  @Put(':id')
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  update(
    @CurrentUser() user: AuthUser,
    @Param() params: PlatformCategoryParamsDto,
    @Body() body: PlatformCategoryUpdateDto,
  ): Promise<PlatformCategory> {
    return this.categories.update(user.id, params.id, body);
  }

  @ApiOperation({
    summary: 'Change parent and / or position among siblings (admin)',
    description:
      'Under itself or a descendant → 422 `category.error.cycle`; a live category under an ' +
      'archived parent → 409 `category.error.archived`.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The category', type: PlatformCategoryDto })
  @Post(':id/move')
  @HttpCode(200)
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  move(
    @CurrentUser() user: AuthUser,
    @Param() params: PlatformCategoryParamsDto,
    @Body() body: PlatformCategoryMoveDto,
  ): Promise<PlatformCategory> {
    return this.categories.move(user.id, params.id, body);
  }

  @ApiOperation({
    summary: 'Archive: hide from the storefront, keep product links (admin)',
    description: 'Live subcategories → 409 `category.error.has-active-children`.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The category', type: PlatformCategoryDto })
  @Post(':id/archive')
  @HttpCode(200)
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  archive(
    @CurrentUser() user: AuthUser,
    @Param() params: PlatformCategoryParamsDto,
  ): Promise<PlatformCategory> {
    return this.categories.archive(user.id, params.id);
  }

  @ApiOperation({
    summary: 'Restore an archived category (admin)',
    description: 'Archived parent → 409 `category.error.archived`.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The category', type: PlatformCategoryDto })
  @Post(':id/restore')
  @HttpCode(200)
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  restore(
    @CurrentUser() user: AuthUser,
    @Param() params: PlatformCategoryParamsDto,
  ): Promise<PlatformCategory> {
    return this.categories.restore(user.id, params.id);
  }

  @ApiOperation({
    summary: 'Delete an empty category (admin)',
    description: 'Products or subcategories → 409 `category.error.in-use` (archive it instead).',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiNoContentResponse({ description: 'Deleted' })
  @Delete(':id')
  @HttpCode(204)
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  async remove(
    @CurrentUser() user: AuthUser,
    @Param() params: PlatformCategoryParamsDto,
  ): Promise<void> {
    await this.categories.remove(user.id, params.id);
  }
}
