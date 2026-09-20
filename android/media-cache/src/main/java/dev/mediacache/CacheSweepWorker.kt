package dev.mediacache

import android.content.Context
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import java.util.concurrent.TimeUnit

/**
 * WorkManager worker that runs proactive sweep and idle cache decay
 * even when the app process is killed. Opens a temporary MediaCache
 * instance from the stored basePath, runs both sweeps, and closes.
 */
class CacheSweepWorker(context: Context, params: WorkerParameters) : Worker(context, params) {

    override fun doWork(): Result {
        val basePath = inputData.getString(KEY_BASE_PATH) ?: return Result.failure()
        val maxSizeBytes = inputData.getLong(KEY_MAX_SIZE, 500L * 1024 * 1024)
        val evictionPolicyInt = inputData.getInt(KEY_EVICTION_POLICY, 2)
        val decayHalfLifeMs = inputData.getLong(KEY_DECAY_HALF_LIFE, 604_800_000)
        val sizeWeight = inputData.getDouble(KEY_SIZE_WEIGHT, 0.0)
        val ageWeight = inputData.getDouble(KEY_AGE_WEIGHT, 0.0)
        val customPolicyType = inputData.getString(KEY_CUSTOM_POLICY_TYPE)
        val customPolicyConfigJson = inputData.getString(KEY_CUSTOM_POLICY_CONFIG)
        val pSweepEnabled = inputData.getBoolean(KEY_PS_ENABLED, false)
        val pSweepTarget = inputData.getDouble(KEY_PS_TARGET, 50.0)
        val pSweepInterval = inputData.getDouble(KEY_PS_INTERVAL, 24.0)
        val idEnabled = inputData.getBoolean(KEY_ID_ENABLED, false)
        val idHalfLife = inputData.getDouble(KEY_ID_HALF_LIFE, 7.0)
        val idMinBudget = inputData.getLong(KEY_ID_MIN_BUDGET, 0)
        val idSweepInterval = inputData.getDouble(KEY_ID_SWEEP_INTERVAL, 12.0)
        val spEnabled = inputData.getBoolean(KEY_SP_ENABLED, false)
        val spThreshold = inputData.getLong(KEY_SP_THRESHOLD, 1024L * 1024 * 1024)
        val spTargetFree = inputData.getLong(KEY_SP_TARGET_FREE, 2L * 1024 * 1024 * 1024)
        val spMinBudget = inputData.getLong(KEY_SP_MIN_BUDGET, 10L * 1024 * 1024)
        val spAggressiveness = inputData.getString(KEY_SP_AGGRESSIVENESS) ?: "moderate"
        val spCooldownMs = inputData.getLong(KEY_SP_COOLDOWN_MS, 60_000)

        val evictionPolicy: EvictionPolicy = when {
            customPolicyType != null && NativeBridge.hasEvictionPolicyFactory(customPolicyType) -> {
                val pConfig = customPolicyConfigJson?.let { json ->
                    try {
                        val obj = org.json.JSONObject(json)
                        val map = mutableMapOf<String, Any>()
                        obj.keys().forEach { k ->
                            val v = obj.get(k)
                            if (v is Boolean || v is String || v is Number) map[k] = v
                        }
                        map
                    } catch (_: Exception) { emptyMap() }
                } ?: emptyMap()
                NativeCustomEvictionPolicy(customPolicyType, pConfig)
            }
            evictionPolicyInt == 0 -> LRUEvictionPolicy()
            evictionPolicyInt == 1 -> LFUEvictionPolicy()
            else -> DecayEvictionPolicy(DecayEvictionConfig(decayHalfLifeMs, sizeWeight, ageWeight))
        }

        val config = CacheConfig(
            basePath = basePath,
            maxSizeBytes = maxSizeBytes,
            evictionPolicy = evictionPolicy,
            proactiveSweep = ProactiveSweepConfig(pSweepEnabled, pSweepTarget, pSweepInterval),
            idleCacheDecay = IdleCacheDecayConfig(idEnabled, idHalfLife, idMinBudget, idSweepInterval),
            storagePressure = StoragePressureConfig(
                spEnabled, spThreshold, spTargetFree, spMinBudget, spAggressiveness, spCooldownMs
            ),
        )

        val cache = MediaCache(config)
        try {
            cache.runBackgroundSweep()
            // Out-of-process storage-pressure coverage (app-dead case): the
            // native core measures free space itself and self-gates on
            // enabled / threshold / cooldown.
            if (spEnabled) cache.checkStoragePressure()
        } finally {
            cache.destroy()
        }

        return Result.success()
    }

    companion object {
        private const val WORK_NAME_PREFIX = "mediacache_sweep_"
        const val KEY_BASE_PATH = "basePath"
        const val KEY_MAX_SIZE = "maxSizeBytes"
        const val KEY_EVICTION_POLICY = "evictionPolicy"
        const val KEY_DECAY_HALF_LIFE = "decayHalfLifeMs"
        const val KEY_SIZE_WEIGHT = "sizeWeight"
        const val KEY_AGE_WEIGHT = "ageWeight"
        const val KEY_CUSTOM_POLICY_TYPE = "customPolicyType"
        const val KEY_CUSTOM_POLICY_CONFIG = "customPolicyConfig"
        const val KEY_PS_ENABLED = "psEnabled"
        const val KEY_PS_TARGET = "psTarget"
        const val KEY_PS_INTERVAL = "psInterval"
        const val KEY_ID_ENABLED = "idEnabled"
        const val KEY_ID_HALF_LIFE = "idHalfLife"
        const val KEY_ID_MIN_BUDGET = "idMinBudget"
        const val KEY_ID_SWEEP_INTERVAL = "idSweepInterval"
        const val KEY_SP_ENABLED = "spEnabled"
        const val KEY_SP_THRESHOLD = "spThreshold"
        const val KEY_SP_TARGET_FREE = "spTargetFree"
        const val KEY_SP_MIN_BUDGET = "spMinBudget"
        const val KEY_SP_AGGRESSIVENESS = "spAggressiveness"
        const val KEY_SP_COOLDOWN_MS = "spCooldownMs"

        /**
         * Schedule periodic background sweeps. Uses the shorter of the two
         * sweep intervals as the repeat period (minimum 15 minutes per WorkManager).
         */
        /**
         * Keyed on the resolved directory, not on `config.basePath`, so the
         * same cache gets the same unique work whether the app named its path
         * or let [CacheLocation] choose it.
         */
        private fun workName(context: Context, config: CacheConfig): String =
            WORK_NAME_PREFIX + config.resolveBasePath(context).hashCode().toUInt().toString(16)

        fun schedule(context: Context, config: CacheConfig) {
            if (!config.proactiveSweep.enabled && !config.idleCacheDecay.enabled &&
                !config.storagePressure.enabled) return

            val intervalHours = minOf(
                if (config.proactiveSweep.enabled) config.proactiveSweep.intervalHours else Double.MAX_VALUE,
                if (config.idleCacheDecay.enabled) config.idleCacheDecay.sweepIntervalHours else Double.MAX_VALUE,
                // Pressure-only schedules poll hourly; the check self-gates on
                // threshold/cooldown so quiet devices pay one StatFs per run.
                if (config.storagePressure.enabled) 1.0 else Double.MAX_VALUE,
            )
            val intervalMinutes = (intervalHours * 60).toLong().coerceAtLeast(15)

            val nativeCustom = config.evictionPolicy as? NativeCustomEvictionPolicy
            val builtIn = config.evictionPolicy as? BuiltInEvictionPolicy

            val data = workDataOf(
                KEY_BASE_PATH to config.resolveBasePath(context),
                KEY_MAX_SIZE to config.maxSizeBytes,
                KEY_EVICTION_POLICY to (builtIn?.nativeType ?: 2),
                KEY_DECAY_HALF_LIFE to (builtIn?.decayHalfLifeMs ?: 604_800_000L),
                KEY_SIZE_WEIGHT to (builtIn?.sizeWeight ?: 0.0),
                KEY_AGE_WEIGHT to (builtIn?.ageWeight ?: 0.0),
                KEY_CUSTOM_POLICY_TYPE to nativeCustom?.type,
                KEY_CUSTOM_POLICY_CONFIG to nativeCustom?.config?.takeIf { it.isNotEmpty() }?.let {
                    org.json.JSONObject(it).toString()
                },
                KEY_PS_ENABLED to config.proactiveSweep.enabled,
                KEY_PS_TARGET to config.proactiveSweep.targetPercent,
                KEY_PS_INTERVAL to config.proactiveSweep.intervalHours,
                KEY_ID_ENABLED to config.idleCacheDecay.enabled,
                KEY_ID_HALF_LIFE to config.idleCacheDecay.halfLifeDays,
                KEY_ID_MIN_BUDGET to config.idleCacheDecay.minBudgetBytes,
                KEY_ID_SWEEP_INTERVAL to config.idleCacheDecay.sweepIntervalHours,
                KEY_SP_ENABLED to config.storagePressure.enabled,
                KEY_SP_THRESHOLD to config.storagePressure.thresholdBytes,
                KEY_SP_TARGET_FREE to config.storagePressure.targetFreeBytes,
                KEY_SP_MIN_BUDGET to config.storagePressure.minBudgetBytes,
                KEY_SP_AGGRESSIVENESS to config.storagePressure.aggressiveness,
                KEY_SP_COOLDOWN_MS to config.storagePressure.cooldownMs,
            )

            val constraints = Constraints.Builder()
                .setRequiresBatteryNotLow(true)
                .build()

            val request = PeriodicWorkRequestBuilder<CacheSweepWorker>(
                intervalMinutes, TimeUnit.MINUTES
            )
                .setInputData(data)
                .setConstraints(constraints)
                .build()

            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                workName(context, config),
                ExistingPeriodicWorkPolicy.UPDATE,
                request
            )
        }

        fun cancel(context: Context, config: CacheConfig) {
            WorkManager.getInstance(context).cancelUniqueWork(workName(context, config))
        }
    }
}
