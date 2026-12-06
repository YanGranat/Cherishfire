package expo.modules.reminderalarmmarker

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.os.Build
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.TimeUnit

class ReminderAlarmMarkerModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ReminderAlarmMarker")

    AsyncFunction("isPresent") {
      val context = checkNotNull(appContext.reactContext)
      val jobs = checkNotNull(context.getSystemService(JobScheduler::class.java))
      // Android 7.0 may keep jobs when it clears alarms. On that version,
      // reconcile existing alarms once per process without a persistent marker.
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.N_MR1 &&
        jobs.getPendingJob(MARKER_JOB_ID)?.service ==
          ComponentName(context, ReminderAlarmMarkerJob::class.java)
    }

    AsyncFunction("markPresent") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N_MR1) {
        val context = checkNotNull(appContext.reactContext)
        val jobs = checkNotNull(context.getSystemService(JobScheduler::class.java))
        val marker = JobInfo.Builder(
          MARKER_JOB_ID,
          ComponentName(context, ReminderAlarmMarkerJob::class.java)
        )
          .setPersisted(true)
          .setMinimumLatency(TimeUnit.DAYS.toMillis(365))
          .build()
        check(jobs.schedule(marker) == JobScheduler.RESULT_SUCCESS)
      }
      Unit
    }
  }

  private companion object {
    const val MARKER_JOB_ID = 0x43465241
  }
}

// The system removes this marker on force-stop together with package alarms.
// It performs no work even if it eventually runs.
class ReminderAlarmMarkerJob : JobService() {
  override fun onStartJob(params: JobParameters): Boolean = false

  override fun onStopJob(params: JobParameters): Boolean = false
}
