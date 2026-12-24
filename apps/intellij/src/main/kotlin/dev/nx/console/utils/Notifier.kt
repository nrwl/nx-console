package dev.nx.console.utils

// import dev.nx.console.ide.project_json_inspection.AnalyzeNxConfigurationFilesNotificationAction
import com.intellij.analysis.problemsView.toolWindow.ProblemsView
import com.intellij.ide.BrowserUtil
import com.intellij.ide.util.PropertiesComponent
import com.intellij.javascript.nodejs.settings.NodeSettingsConfigurable
import com.intellij.notification.*
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.options.ShowSettingsUtil
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import dev.nx.console.NxConsoleBundle
import dev.nx.console.nxls.NxRefreshWorkspaceAction
import dev.nx.console.settings.NxConsoleSettingsConfigurable
import dev.nx.console.telemetry.actions.TelemetryOptInAction
import dev.nx.console.telemetry.actions.TelemetryOptOutAction
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import org.eclipse.lsp4j.jsonrpc.MessageIssueException
import org.jetbrains.annotations.VisibleForTesting

class Notifier {
    companion object {
        private fun getGroup(): NotificationGroup {
            return NotificationGroupManager.getInstance().getNotificationGroup("Nx Console")
        }

        fun notifyNxlsError(project: Project) {
            getGroup()
                .createNotification(
                    NxConsoleBundle.message("nxls.not.started"),
                    NotificationType.ERROR,
                )
                .setTitle("Nx Console")
                .setSuggestionType(true)
                .addAction(NxRefreshWorkspaceAction())
                .notify(project)
        }

        fun notifyTelemetry(project: Project) {
            getGroup()
                .createNotification(
                    NxConsoleBundle.message("nx.telemetry.permission"),
                    NotificationType.INFORMATION,
                )
                .setTitle("Nx Console")
                .addActions(
                    listOf(
                        TelemetryOptInAction(),
                        TelemetryOptOutAction(),
                        object : AnAction("Learn more") {
                            override fun actionPerformed(e: AnActionEvent) {
                                BrowserUtil.browse(
                                    "https://nx.dev/docs/guides/nx-console/console-telemetry#collected-data"
                                )
                            }
                        },
                    )
                        as Collection<AnAction>
                )
                .notify(project)
        }

        fun notifyNoProject(project: Project, path: String?) {
            if (path == null) {
                notifyAnything(project, "Couldn't find project.", NotificationType.ERROR)
            } else {
                notifyAnything(
                    project,
                    "Couldn't find a project at $path. Are you sure this path belongs to an Nx project?",
                    NotificationType.ERROR,
                )
            }
        }

        private val lspIssueExceptionThrottler =
            Throttler(1000L, CoroutineScope(Dispatchers.Default))

        fun notifyLspMessageIssueExceptionThrottled(
            project: Project,
            requestName: String,
            e: MessageIssueException,
        ) = lspIssueExceptionThrottler.throttle {
            notifyLSPMessageIssueException(project, requestName, e)
        }

        fun notifyLSPMessageIssueException(
            project: Project,
            requestName: String,
            e: MessageIssueException,
        ) {
            getGroup()
                .createNotification(
                    "<html>" +
                        "Nx Console ran into problems reading your workspace files during the following request:" +
                        "<br>" +
                        requestName +
                        "<br>" +
                        "<pre>${e.issues.first().cause.message}</pre><br>" +
                        "Make sure to double-check your project.json & nx.json files for syntax errors below." +
                        "</html>",
                    NotificationType.ERROR,
                )
                .setTitle("Nx Console")
                //                .addAction(AnalyzeNxConfigurationFilesNotificationAction())
                .notify(project)
        }

        fun notifyNoNodeInterpreter(project: Project) {
            getGroup()
                .createNotification(
                    NxConsoleBundle.message("interpreter.not.configured"),
                    NotificationType.ERROR,
                )
                .setTitle("Nx Console")
                .addAction(
                    NotificationAction.createSimpleExpiring("Configure Node interpreter") {
                        NodeSettingsConfigurable.showSettingsDialog(project)
                    }
                )
                .notify(project)
        }

        fun notifyJCEFNotEnabled(project: Project) {
            getGroup()
                .createNotification(
                    "Can't open the Generate UI - Your IDE doesn't support JCEF.",
                    NotificationType.ERROR,
                )
                .setTitle("Nx Console")
                .addAction(
                    NotificationAction.createSimpleExpiring("Learn more") {
                        BrowserUtil.browse("https://plugins.jetbrains.com/docs/intellij/jcef.html")
                    }
                )
                .notify(project)
        }

        fun notifyNxRefresh(project: Project): Notification? {
            val hideNotificationPropertyKey = "dev.nx.console.hide_nx_refresh_notification"

            val shouldHideNotification =
                PropertiesComponent.getInstance(project).getBoolean(hideNotificationPropertyKey)

            if (shouldHideNotification) {
                return null
            }

            val notification =
                getGroup()
                    .createNotification(
                        "Refreshing Nx Workspace. You can check the progress in the status bar.",
                        NotificationType.INFORMATION,
                    )
                    .setTitle("Nx Console")

            notification.addActions(
                setOf(
                    NotificationAction.createSimpleExpiring("OK") { notification.expire() },
                    NotificationAction.createSimpleExpiring("Don't show again") {
                        notification.expire()
                        PropertiesComponent.getInstance(project)
                            .setValue(hideNotificationPropertyKey, true)
                    },
                )
            )

            notification.notify(project)

            return notification
        }

        @VisibleForTesting
        internal fun noGeneratorsMessage(
            hasNxErrors: Boolean,
            activeFilterMatchers: List<String>,
        ): String =
            when {
                activeFilterMatchers.isNotEmpty() ->
                    "No generators matched the active generator filter (${activeFilterMatchers.joinToString(", ")}). " +
                        "Update or remove the filter in Nx Console settings."
                hasNxErrors -> "No generators found. View Nx Errors for more information."
                else -> "No generators found. View logs for more information."
            }

        fun notifyNoGenerators(
            project: Project,
            hasNxErrors: Boolean,
            activeFilterMatchers: List<String> = emptyList(),
        ) {
            val message = noGeneratorsMessage(hasNxErrors, activeFilterMatchers)

            val notification =
                getGroup()
                    .createNotification(message, NotificationType.ERROR)
                    .setTitle("Nx Console")

            if (activeFilterMatchers.isNotEmpty()) {
                notification.addAction(
                    NotificationAction.createSimpleExpiring("Open Nx Console Settings") {
                        ShowSettingsUtil.getInstance()
                            .showSettingsDialog(project, NxConsoleSettingsConfigurable::class.java)
                    }
                )
            } else if (hasNxErrors) {
                notification.addAction(
                    NotificationAction.createSimpleExpiring("View Nx Errors") {
                        ProblemsView.getToolWindow(project)?.show()
                    }
                )
            } else {
                ActionManager.getInstance().getAction("OpenLog")?.let { notification.addAction(it) }
            }
            notification.notify(project)
        }

        fun notifyMCPSettingNeedsRefresh(project: Project) {
            getGroup()
                .createNotification(
                    "MCP server installed. Please restart the IDE to apply the setting and start the server.",
                    NotificationType.INFORMATION,
                )
                .setTitle("Nx Console")
                .addAction(
                    object : AnAction("Restart IDE"), DumbAware {
                        override fun actionPerformed(e: AnActionEvent) {
                            ApplicationManager.getApplication().restart()
                        }
                    }
                )
                .notify(project)
        }

        fun notifyCloudAccessDenied(project: Project, message: String, checkAgain: () -> Unit) {
            getGroup()
                .createNotification(message, NotificationType.WARNING)
                .setTitle("Nx Console")
                .addAction(NotificationAction.createSimpleExpiring("Check again") { checkAgain() })
                .notify(project)
        }

        fun notifyAnything(
            project: Project,
            message: String,
            type: NotificationType = NotificationType.INFORMATION,
        ) {
            getGroup().createNotification(message, type).setTitle("Nx Console").notify(project)
        }

        fun notifyAiAssistantPluginRequired(project: Project) {
            getGroup()
                .createNotification(
                    "This action sets up the MCP server for the AI Assistant plugin. Install/Enable the AI Assistant plugin to proceed, or configure the MCP server manually for other tools.",
                    NotificationType.WARNING,
                )
                .setTitle("Nx Console")
                .addAction(
                    NotificationAction.createSimpleExpiring("Learn More") {
                        BrowserUtil.browse(
                            "https://nx.dev/docs/getting-started/ai-setup#manual-setup-for-other-ai-clients"
                        )
                    }
                )
                .notify(project)
        }
    }
}
