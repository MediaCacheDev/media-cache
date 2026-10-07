package dev.mediacache

import android.content.Context
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * WorkManager worker that runs proactive sweep and idle cache decay
 * even when the app process is killed. Opens a temporary native cache from
 * the config the app scheduled it with, runs both sweeps, and closes.
 *
 * The worker opens the cache from the same config JSON the app's own
 * [MediaCache] is built from, so it sees the same storage and index adapters,
 * layout, naming and video shape - and runs the same plugins, so an eviction
 * veto holds in the background too. A narrower config would sweep a different
 * index, or delete the wrong paths.
 */
class CacheSweepWorker(context: Context, params: WorkerParameters) : Worker(context, params) {

    override fun doWork(): Result {
        val configJson = inputData.getString(KEY_CONFIG_JSON) ?: return Result.failure()
        val plugins = parsePlugins(inputData.getString(KEY_PLUGINS))
        val customPolicy = inputData.getString(KEY_CUSTOM_POLICY_TYPE)?.let { type ->
            NativeCustomEvictionPolicy(type, parseScalars(inputData.getString(KEY_CUSTOM_POLICY_CONFIG)))
        }

        MediaCache.withDetachedNativeCache(configJson, plugins, customPolicy) { ptr ->
            NativeBridge.runBackgroundSweep(ptr)
            // Out-of-process storage-pressure coverage (app-dead case): the
            // native core measures free space itself and self-gates on
            // enabled / threshold / cooldown.
            NativeBridge.checkStoragePressure(ptr, -1L, false)
        }
        return Result.success()
    }

    companion object {
        private const val WORK_NAME_PREFIX = "mediacache_sweep_"
        const val KEY_CONFIG_JSON = "configJson"
        const val KEY_PLUGINS = "plugins"
        const val KEY_CUSTOM_POLICY_TYPE = "customPolicyType"
        const val KEY_CUSTOM_POLICY_CONFIG = "customPolicyConfig"

        /**
         * Keyed on the resolved directory, not on `config.basePath`, so the
         * same cache gets the same unique work whether the app named its path
         * or let [CacheLocation] choose it.
         */
        private fun workName(context: Context, config: CacheConfig): String =
            WORK_NAME_PREFIX + config.resolveBasePath(context).hashCode().toUInt().toString(16)

        /**
         * Schedule periodic background sweeps. Uses the shorter of the two
         * sweep intervals as the repeat period (minimum 15 minutes per WorkManager).
         */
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

            val constraints = Constraints.Builder()
                .setRequiresBatteryNotLow(true)
                .build()

            val request = PeriodicWorkRequestBuilder<CacheSweepWorker>(
                intervalMinutes, TimeUnit.MINUTES
            )
                .setInputData(inputData(config, config.resolveBasePath(context)))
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

        /**
         * What the worker needs to reopen this cache: the config JSON plus the
         * factory references JSON can't carry (plugins, a custom eviction
         * policy), which the worker re-instantiates from their registered C++
         * factories.
         */
        internal fun inputData(config: CacheConfig, basePath: String): Data {
            val customPolicy = config.evictionPolicy as? NativeCustomEvictionPolicy
            return workDataOf(
                KEY_CONFIG_JSON to MediaCache.nativeConfigJson(config, basePath).toString(),
                KEY_PLUGINS to config.plugins.takeIf { it.isNotEmpty() }?.let { plugins ->
                    JSONArray(plugins.map { p ->
                        JSONObject().put("type", p.type).put("config", JSONObject(p.config))
                    }).toString()
                },
                KEY_CUSTOM_POLICY_TYPE to customPolicy?.type,
                KEY_CUSTOM_POLICY_CONFIG to customPolicy?.config?.takeIf { it.isNotEmpty() }?.let {
                    JSONObject(it).toString()
                },
            )
        }

        internal fun parsePlugins(json: String?): List<NativeCustomCachePlugin> {
            if (json == null) return emptyList()
            val array = JSONArray(json)
            return (0 until array.length()).map { i ->
                val obj = array.getJSONObject(i)
                NativeCustomCachePlugin(obj.getString("type"), parseScalars(obj.optJSONObject("config")?.toString()))
            }
        }

        private fun parseScalars(json: String?): Map<String, Any> {
            if (json == null) return emptyMap()
            val obj = JSONObject(json)
            return obj.keys().asSequence()
                .mapNotNull { k -> obj.get(k).takeIf { it is Boolean || it is String || it is Number }?.let { k to it } }
                .toMap()
        }
    }
}
