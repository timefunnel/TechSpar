import type { ProviderSettingsRepository, TrainingPreferencesStore, StoredProviderSettings } from './ports.ts'
import type { TrainingSettings } from './model.ts'

/** Routes each field family to its single owner; secrets remain outside the sync source. */
export class SourcedProviderSettingsRepository implements ProviderSettingsRepository {
  constructor(private readonly configuration: ProviderSettingsRepository, private readonly training: TrainingPreferencesStore) {}
  loadProvider(userId: string) { return this.configuration.loadProvider(userId) }
  saveProvider(userId: string, value: StoredProviderSettings) { return this.configuration.saveProvider(userId, value) }
  loadTraining(userId: string) { return this.training.loadTraining(userId) }
  saveTraining(userId: string, value: TrainingSettings) { return this.training.saveTraining(userId, value) }
  loadLastReindexAt(userId: string) { return this.configuration.loadLastReindexAt(userId) }
  saveLastReindexAt(userId: string, value: string) { return this.configuration.saveLastReindexAt(userId, value) }
  loadSystem() { return this.configuration.loadSystem() }
  saveSystem(value: { allow_registration: boolean }) { return this.configuration.saveSystem(value) }
}
