import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import { DomainError } from '../../../../packages/iam/src/errors.js';
import type { HttpResponse } from './request-auth.js';

/** 领域错误统一输出 { error, details? }；其余 HTTP 异常保持 Nest 默认行为。 */
@Catch(DomainError)
export class DomainErrorFilter implements ExceptionFilter {
  catch(error: DomainError, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<HttpResponse>();
    if (error.code === 'RATE_LIMITED') {
      const seconds = (error.details as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds ?? 60;
      response.setHeader('Retry-After', String(seconds));
      response.status(error.status).json({ error: error.code });
      return;
    }
    response.status(error.status).json(error.details === undefined ? { error: error.code } : { error: error.code, details: error.details });
  }
}

/** 登录失败统一 401，不区分账号不存在、密码错误、锁定或停用。 */
export class InvalidCredentials extends HttpException {
  constructor() {
    super({ error: 'INVALID_CREDENTIALS' }, 401);
  }
}
