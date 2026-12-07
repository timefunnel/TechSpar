import { expect, test } from 'bun:test'
import { EmbeddingService, emptyEmbeddingSettings, emptyServiceSettings, type EmbeddingSettings, type ProviderSettingsRepository } from '@techspar/core'
import { dependencyStub } from './contracts/real-service-harness.ts'
const context={userId:'synthetic-account',requestId:'signature',signal:new AbortController().signal}
test('index signatures distinguish endpoints, models and local identities without including credential rotations',async()=>{
  let config:EmbeddingSettings={...emptyEmbeddingSettings(),backend:'api',api_base:'https://api.example.test/v1',api_key:'synthetic-a',api_model:'same-model'}
  const settings=dependencyStub<ProviderSettingsRepository>({async loadProvider(){return{embedding:config,services:emptyServiceSettings()}}})
  const service=new EmbeddingService(settings,{llm:{api_base:'',api_key:'',model:''},embedding:{api_base:'',api_key:'',api_model:''},dailyCallLimit:0,tokenLimit:0,tokenWindow:'day'},{async create(){throw new Error('Signature checks must not call a provider')}})
  const first=await service.signature(context);config={...config,api_key:'synthetic-b'};expect(await service.signature(context)).toBe(first)
  config={...config,api_base:'https://second.example.test/v1'};expect(await service.signature(context)).not.toBe(first)
  config={...config,api_base:'https://api.example.test/v1',api_model:'other-model'};expect(await service.signature(context)).not.toBe(first)
  config={...emptyEmbeddingSettings(),backend:'local',local_model:'local-a',local_path:'/synthetic/model'};const local=await service.signature(context)
  config={...config,local_model:'local-b'};expect(await service.signature(context)).not.toBe(local)
  expect(first).toMatch(/^embedding-config-v1:[0-9a-f]{64}$/);expect(first).not.toContain('synthetic-a')
})
