import { Controller, Header, HttpCode, Post, Req } from '@nestjs/common';
import type { FeishuCardCallbacks } from '../../../../packages/push/src/feishu-card-callbacks.js';
import type { HttpRequest } from './request-auth.js';

export function createFeishuCardController({ callbacks }: { callbacks: FeishuCardCallbacks }) {
  @Controller('hooks/feishu')
  class FeishuCardController {
    @Post('card') @HttpCode(200) @Header('Cache-Control', 'no-store')
    receive(@Req() request: HttpRequest) { return callbacks.receive(request.headers, request.rawBody); }
  }
  return FeishuCardController;
}
