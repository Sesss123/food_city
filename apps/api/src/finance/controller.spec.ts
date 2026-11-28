import 'reflect-metadata';
import {describe,it,expect} from 'vitest';
import {FinanceController} from './controller.js';
describe('financial authorization surface',()=>{
 it('declares authenticated access on every REST route',()=>{for(const name of Object.getOwnPropertyNames(FinanceController.prototype)){if(name==='constructor') continue; const method=Object.getOwnPropertyDescriptor(FinanceController.prototype,name)?.value;if(typeof method!=='function'||!Reflect.hasMetadata('path',method))continue;expect(Reflect.getMetadata('public',method),name).not.toBe(true);expect(Reflect.getMetadata('sessionAccess',method),name).toBe(true);}});
 it('requires current step-up on both command dispatch paths',()=>{for(const name of ['command','documentCommand'])expect(Reflect.getMetadata('stepUp',Object.getOwnPropertyDescriptor(FinanceController.prototype,name)!.value)).toBe(true);});
});
