import groovy.json.JsonOutput
import java.time.Duration
import org.intellij.markdown.flavours.gfm.GFMFlavourDescriptor
import org.intellij.markdown.html.HtmlGenerator
import org.intellij.markdown.parser.MarkdownParser
import org.jetbrains.intellij.platform.gradle.tasks.RunIdeTask
import org.jetbrains.intellij.platform.gradle.tasks.VerifyPluginTask
import org.jetbrains.intellij.platform.gradle.tasks.VerifyPluginTask.FailureLevel
import org.jetbrains.intellij.platform.gradle.tasks.VerifyPluginTask.VerificationReportsFormats
import org.jetbrains.kotlin.gradle.dsl.JvmDefaultMode
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.tasks.KotlinCompile

buildscript {
    repositories { mavenCentral() }
    dependencies { classpath("org.jetbrains:markdown:0.7.3") }
}

fun isWindows(): Boolean {
    return System.getProperty("os.name").lowercase().startsWith("windows")
}

fun markdownToHTML(markdown: String): String {
    val flavour = GFMFlavourDescriptor()
    val tree = MarkdownParser(flavour).buildMarkdownTreeFromString(markdown)
    return HtmlGenerator(markdown, tree, flavour)
        .generateHtml()
        .removePrefix("<body>")
        .removeSuffix("</body>")
}

val nxlsRoot = "${rootDir}/dist/apps/nxls"
// On CI, only configure the verifier IDEs when verification is requested, so project graph
// computation and other tasks don't resolve them.
val enablePluginVerification =
    System.getenv("CI") == null ||
        gradle.startParameter.taskNames.any { it.substringAfterLast(':') == "verifyPlugin" }

layout.buildDirectory.set(
    layout.dir(
        providers
            .gradleProperty("nxConsole.buildDir")
            .map { rootProject.file(it) }
            .orElse(rootProject.file("dist/apps/intellij"))
    )
)

plugins {
    id("dev.nx.gradle.project-graph") version ("0.1.27")
    id("java")
    id("org.jetbrains.intellij.platform") version "2.20.1"
}

group = providers.gradleProperty("pluginGroup").get()

version = providers.gradleProperty("version").get()

val automation = sourceSets.create("automation")
val automationPort =
    providers
        .gradleProperty("automationPort")
        .orElse(providers.environmentVariable("NX_AUTOMATION_PORT"))
        .map(String::toInt)
        .orElse(20000 + (rootDir.absolutePath.hashCode().toUInt() % 20000u).toInt())
val automationOutput =
    providers
        .environmentVariable("NX_AUTOMATION_OUTPUT")
        .map { rootProject.file(it) }
        .orElse(layout.buildDirectory.dir("automation").map { it.asFile })
val automationDriverVersion = providers.provider { intellijPlatform.productInfo.buildNumber }
val automationJcefApi = providers.provider {
    intellijPlatform.platformPath.resolve(
        "plugins/jcef-plugin/lib/modules/intellij.libraries.jcef.jar"
    )
}

dependencies {
    add(automation.compileOnlyConfigurationName, files(automationJcefApi))
    listOf("driver-sdk", "driver-model").forEach { artifact ->
        add(
            automation.implementationConfigurationName,
            automationDriverVersion.map { "com.jetbrains.intellij.driver:$artifact:$it" },
        )
    }
}

intellijPlatformTesting {
    runIde {
        create("runAutomationIde") {
            localPath =
                layout.dir(
                    providers
                        .gradleProperty("automationIdePath")
                        .map { file(it) }
                        .orElse(providers.provider { intellijPlatform.platformPath.toFile() })
                )
            sandboxDirectory =
                layout.dir(
                    providers
                        .environmentVariable("NX_AUTOMATION_SANDBOX")
                        .map { rootProject.file(it) }
                        .orElse(layout.buildDirectory.dir("automation-sandbox").map { it.asFile })
                )
            prepareSandboxTask {
                from(nxlsRoot) { into("${intellijPlatform.projectName.get()}/nxls") }
            }
            task {
                environment = environment.filterKeys { it != "CI" && it != "NX_DAEMON" }
                systemProperty(
                    "nx.console.automation.runId",
                    providers.environmentVariable("NX_AUTOMATION_RUN_ID").orElse("").get(),
                )
                systemProperty("com.sun.management.jmxremote", "true")
                systemProperty("com.sun.management.jmxremote.host", "127.0.0.1")
                systemProperty("com.sun.management.jmxremote.port", automationPort.get())
                systemProperty("com.sun.management.jmxremote.rmi.port", automationPort.get())
                systemProperty("com.sun.management.jmxremote.authenticate", "false")
                systemProperty("com.sun.management.jmxremote.ssl", "false")
                systemProperty(
                    "com.sun.management.jmxremote.serial.filter.pattern",
                    "java.**;javax.**;com.intellij.driver.model.**",
                )
                systemProperty("java.rmi.server.hostname", "127.0.0.1")
                systemProperty("nx.console.automation.workspace", rootDir.absolutePath)
                systemProperty("expose.ui.hierarchy.url", "true")
                systemProperty("idea.trust.all.projects", "true")
                systemProperty("idea.is.integration.test", "true")
                // Development versions can match Marketplace's incompatible published releases.
                systemProperty("idea.ignore.disabled.plugins", "true")
                // IntelliJ recognizes this test policy version without a first-run dialog.
                systemProperty("jb.privacy.policy.text", "<!--999.999-->")
                systemProperty("jb.consents.confirmation.enabled", "false")
                systemProperty("ide.show.tips.on.startup.default.value", "false")
                if (System.getProperty("os.name").startsWith("Linux")) {
                    // IntelliJ's "auto" toolkit joins the desktop's Wayland session even when
                    // DISPLAY points at the automation's virtual X server, which x11grab records.
                    jvmArgumentProviders.add(
                        CommandLineArgumentProvider { listOf("-Dawt.toolkit.name=XToolkit") }
                    )
                }
                args(
                    providers
                        .gradleProperty("automationProject")
                        .orElse(providers.environmentVariable("NX_AUTOMATION_PROJECT"))
                        .orElse(rootDir.absolutePath)
                        .get()
                )
                doFirst {
                    logger.lifecycle("Automation JMX endpoint: 127.0.0.1:${automationPort.get()}")
                }
            }
        }
    }
}

tasks.register<JavaExec>("runAutomation") {
    group = "verification"
    description = "Runs a Kotlin scenario against this worktree's automation IDE."
    classpath = automation.runtimeClasspath
    mainClass =
        providers.gradleProperty("automationMain").orElse("dev.nx.console.automation.InspectIdeKt")
    systemProperty("nx.console.automation.port", automationPort.get())
    systemProperty("nx.console.automation.workspace", rootDir.absolutePath)
    systemProperty("nx.console.automation.output", automationOutput.get().absolutePath)
    workingDir = rootDir
    maxHeapSize = "1g"
}

tasks.register("prepareAutomationClient") {
    group = "verification"
    description = "Builds the Kotlin client and exports its Java runtime for the e2e runner."
    dependsOn(automation.classesTaskName)
    val classpathFile = automationOutput.map { it.resolve("automation-classpath.txt") }
    val javaFile = automationOutput.map { it.resolve("automation-java.txt") }
    outputs.files(classpathFile, javaFile)
    doLast {
        classpathFile.get().parentFile.mkdirs()
        classpathFile.get().writeText(automation.runtimeClasspath.asPath)
        val launcher = tasks.named<JavaExec>("runAutomation").get().javaLauncher.get()
        javaFile.get().writeText(launcher.executablePath.asFile.absolutePath)
    }
}

tasks.register("prepareE2e") {
    group = "verification"
    description = "Exports the resolved automation launch configuration without starting the IDE."
    dependsOn("prepareAutomationClient", "prepareSandbox_runAutomationIde")
    val launchFile = layout.buildDirectory.file("e2e-launch.json")
    outputs.file(launchFile)
    outputs.upToDateWhen { false }
    doLast {
        val ide = tasks.named<RunIdeTask>("runAutomationIde").get()
        check(!ide.splitMode.get() && !ide.composeHotReload.get())
        // RunIdeTask applies this inside exec(), which the exporter does not invoke.
        ide.systemProperty("idea.auto.reload.plugins", ide.autoReload.get())
        launchFile
            .get()
            .asFile
            .writeText(
                JsonOutput.toJson(
                    mapOf(
                        "java" to ide.javaLauncher.get().executablePath.asFile.absolutePath,
                        "jvmArgs" to ide.allJvmArgs,
                        "classpath" to ide.classpath.files.map { it.absolutePath },
                        "mainClass" to ide.mainClass.get(),
                        "args" to
                            (ide.args.orEmpty() +
                                ide.argumentProviders.flatMap { it.asArguments() }),
                        "cwd" to ide.platformPath.toFile().absolutePath,
                        "clientClasspath" to
                            automation.runtimeClasspath.files
                                .filter { it.exists() }
                                .map { it.absolutePath },
                    )
                )
            )
    }
}

// Configure project's dependencies
repositories { intellijPlatform { defaultRepositories() } }

configurations.all {
    exclude("org.slf4j", "slf4j-api")
    // Gson and lsp4j are supplied by the platform SDK.
    exclude("com.google.code.gson", "gson")
    exclude("org.jetbrains.kotlin", "kotlin-stdlib-jdk7")
    exclude("org.jetbrains.kotlin", "kotlin-stdlib-jdk8")
    exclude("org.jetbrains.kotlin", "kotlin-stdlib-common")
    exclude("org.jetbrains.kotlinx", "kotlinx-coroutines-jdk8")
    exclude("org.jetbrains.kotlinx", "kotlinx-coroutines-core")
}

// Use the SDK stdlib at runtime, including its coroutine debug metadata support in tests.
configurations
    .matching { it.name == "runtimeClasspath" || it.name == "testRuntimeClasspath" }
    .configureEach { exclude("org.jetbrains.kotlin", "kotlin-stdlib") }

dependencies {
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.11.0")

    implementation("io.github.z4kn4fein:semver:2.0.0")

    implementation("io.github.nsk90:kstatemachine:0.31.0")
    implementation("io.github.nsk90:kstatemachine-coroutines:0.31.0")

    // Add Kotlin test dependency
    testImplementation(kotlin("test"))
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.9.0")
    testImplementation("junit:junit:4.13.2")

    intellijPlatform {
        val type = providers.gradleProperty("platformType")
        val version = providers.gradleProperty("platformVersion")
        create(type, version) { useCache = true }

        bundledPlugins(
            providers.gradleProperty("platformPlugins").map { plugins ->
                plugins.split(',').map(String::trim).filter(String::isNotEmpty)
            }
        )
        if (enablePluginVerification) {
            pluginVerifier("1.411")
        }
        zipSigner()
        // Add test framework configuration
        testFramework(org.jetbrains.intellij.platform.gradle.TestFrameworkType.Platform)
    }
    implementation(project(":intellij-models"))
}

ktfmt { kotlinLangStyle() }

kotlin { jvmToolchain(25) }

intellijPlatform {
    projectName = providers.gradleProperty("pluginName").get()

    pluginConfiguration {
        version = providers.gradleProperty("version").get()
        ideaVersion { sinceBuild = providers.gradleProperty("pluginSinceBuild").get() }
        description =
            providers.fileContents(layout.projectDirectory.file("README.md")).asText.map {
                val start = "<!-- Plugin description -->"
                val end = "<!-- Plugin description end -->"

                with(it.lines()) {
                    if (!containsAll(listOf(start, end))) {
                        throw GradleException(
                            "Plugin description section not found in README.md:\n$start ... $end"
                        )
                    }
                    subList(indexOf(start) + 1, indexOf(end))
                        .joinToString("\n")
                        .let(::markdownToHTML)
                }
            }
    }
    signing {
        certificateChain.set(System.getenv("CERTIFICATE_CHAIN"))
        privateKey.set(System.getenv("PRIVATE_KEY"))
        password.set(System.getenv("PRIVATE_KEY_PASSWORD"))
    }
    publishing {
        token.set(System.getenv("PUBLISH_TOKEN"))
        // version is based on the SemVer (https://semver.org) and supports pre-release
        // labels, like 2.1.7-alpha.3
        // Specify pre-release label to publish the plugin in a custom Release Channel
        // automatically. Read more:
        // https://plugins.jetbrains.com/docs/intellij/deployment.html#specifying-a-release-channel
        //        val channel: String =
        //            properties("pluginVersion").split('-').getOrElse(1) { "default"
        // }.split('.').first()
        //        channels.set(listOf(channel))
    }
    if (enablePluginVerification) {
        pluginVerification {
            failureLevel =
                listOf(
                    FailureLevel.COMPATIBILITY_PROBLEMS,
                    FailureLevel.INVALID_PLUGIN,
                    FailureLevel.MISSING_DEPENDENCIES,
                    FailureLevel.INTERNAL_API_USAGES,
                    FailureLevel.EXPERIMENTAL_API_USAGES,
                    FailureLevel.SCHEDULED_FOR_REMOVAL_API_USAGES,
                    FailureLevel.OVERRIDE_ONLY_API_USAGES,
                    FailureLevel.NON_EXTENDABLE_API_USAGES,
                )
            ides {
                create("IU", "2026.2.5") { useCache = true }
                create("IU", "2026.3") { useCache = true }
            }
        }
    }
}

tasks.named<VerifyPluginTask>("verifyPlugin") {
    // All required plugin dependencies are bundled with the pinned IDEs.
    offline = true

    // The verifier's ignored-problems filter only handles compatibility problems.
    failureLevel.set(
        failureLevel.get().filterNot {
            it == FailureLevel.INTERNAL_API_USAGES || it == FailureLevel.EXPERIMENTAL_API_USAGES
        }
    )
    verificationReportsFormats.set(
        listOf(VerificationReportsFormats.PLAIN, VerificationReportsFormats.HTML)
    )

    val allowedUsagesFile = layout.projectDirectory.file("allowed-plugin-verifier-api-usages.txt")
    inputs.file(allowedUsagesFile)
    doFirst {
        check(verificationReportsDirectory.get().asFile.deleteRecursively()) {
            "Could not clear Plugin Verifier reports"
        }
    }
    doLast {
        val allowedUsages =
            allowedUsagesFile.asFile.readLines().filterNot { it.startsWith("#") }.toSet()
        val verdicts =
            verificationReportsDirectory
                .get()
                .asFile
                .walkTopDown()
                .filter { it.name == "verification-verdict.txt" }
                .toList()
        check(verdicts.isNotEmpty()) { "Plugin Verifier did not write any plain-text verdicts" }

        val unexpectedUsages =
            verdicts
                .flatMap { verdict ->
                    val summary = verdict.readText()
                    listOf("internal", "experimental").flatMap { category ->
                        val report = verdict.resolveSibling("$category-api-usages.txt")
                        if (summary.contains(" of $category API") || report.exists()) {
                            report.readLines().filter { it.isNotBlank() && it !in allowedUsages }
                        } else {
                            emptyList()
                        }
                    }
                }
                .distinct()
        if (unexpectedUsages.isNotEmpty()) {
            throw GradleException(
                "Unapproved Plugin Verifier API usages:\n" + unexpectedUsages.joinToString("\n")
            )
        }
    }
}

if (System.getenv("CI") == null) {
    intellijPlatformTesting {
        runIde {
            create("runIntelliJLatest") {
                version = "2026.2.5"
                prepareSandboxTask {
                    from(nxlsRoot) {
                        include("**")
                        include("**/**")
                        into(intellijPlatform.projectName.map { "$it/nxls" }.get())
                    }
                }
            }
        }
    }
}

tasks.withType<KotlinCompile> {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_25)
        // Without this, classes implementing platform interfaces get bridge overrides for every
        // default method, which Plugin Verifier reports as deprecated/experimental API usages.
        jvmDefault.set(JvmDefaultMode.NO_COMPATIBILITY)
        freeCompilerArgs.add("-Xskip-metadata-version-check")
    }
}

tasks {
    prepareSandbox() {
        from(nxlsRoot) {
            include("**")
            include("**/**")
            into(intellijPlatform.projectName.map { "$it/nxls" }.get())
        }
    }

    jar {
        dependsOn("copyGenerateUiV2Artifacts", "copyCloudFixWebviewArtifacts")
        archiveBaseName.set("nx-console")
    }

    withType<RunIdeTask> {
        maxHeapSize =
            if (name == "runAutomationIde") {
                providers.environmentVariable("NX_AUTOMATION_IDE_HEAP").orElse("2g").get()
            } else "6g"
    }

    test {
        useJUnit()
        include("**/*Test.class")
        // Turn a hung test IDE into a failure with captured output instead of a silent CI timeout.
        timeout.set(Duration.ofMinutes(20))

        testLogging {
            events("started", "passed", "skipped", "failed", "standardOut", "standardError")
            showExceptions = true
            showStackTraces = true
            showCauses = true
            exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
        }
    }
}

tasks.register<Copy>("copyGenerateUiV2Artifacts") {
    from("${rootDir}/dist/apps/generate-ui-v2")
    include("*.js", "*.css")
    into(layout.buildDirectory.file("resources/main/generate_ui_v2"))
}

tasks.register<Copy>("copyCloudFixWebviewArtifacts") {
    from("${rootDir}/dist/libs/shared/cloud-fix-webview")
    include("*.js", "*.css", "*.html", "assets/**")
    into(layout.buildDirectory.file("resources/main/cloud_fix_webview"))
}

tasks.register<DefaultTask>("publish") {
    // does nothing
    group = "publish"
    description = "Placeholder task to workaround the semantic-release plugin"
}

allprojects { apply { plugin("dev.nx.gradle.project-graph") } }
