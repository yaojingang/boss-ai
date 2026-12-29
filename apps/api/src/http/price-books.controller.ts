import { Body,Controller,Get,Post,Req } from '@nestjs/common';
import type { PriceBookService } from '../../../../packages/pricing/src/books.js';
import { enforce,type RateLimiter } from './rate-limit.js';
import type { HttpRequest,RequestAuth } from './request-auth.js';
export function createPriceBooksController({priceBooks,request,limiter}:{priceBooks:PriceBookService;request:RequestAuth;limiter?:RateLimiter|undefined}){
 @Controller('api/price-books')
 class PriceBooksController{
  @Get() async view(@Req() req:HttpRequest){return priceBooks.view((await request.require(req,{scope:'admin:data:read'})).actor);}
  @Post() async create(@Req() req:HttpRequest,@Body() body:unknown){const {actor}=await request.require(req,{csrf:true,scope:'admin:site:write'});await enforce(limiter,'price-books:'+actor.memberId,5,60_000);return priceBooks.create(actor,body);}
 }
 return PriceBooksController;
}
