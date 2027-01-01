plugins { id("com.android.application") }

android {
    namespace = "app.theone.android"
    compileSdk = 37
    defaultConfig {
        applicationId = "app.theone.android"
        minSdk = 28
        targetSdk = 37
        versionCode = 1
        versionName = "0.1.0"
        ndk { abiFilters += "arm64-v8a" }
    }
    androidResources {
        noCompress += listOf("ttf")
    }
    buildFeatures { buildConfig = true }
}

/** Bundles the app's fonts, OFL-1.1 licenses, and Mozilla CA roots into APK assets/. */
abstract class SharedAssets : DefaultTask() {
    @get:InputFiles abstract val fonts: ConfigurableFileCollection
    @get:InputFiles abstract val certs: ConfigurableFileCollection
    @get:OutputDirectory abstract val into: DirectoryProperty
    @get:Inject abstract val files: FileSystemOperations

    @TaskAction fun copy() {
        files.sync {
            into(this@SharedAssets.into)
            from(fonts) { into("fonts") }
            from(certs) { into("certs") }
            includeEmptyDirs = false
        }
    }
}

val shared = tasks.register<SharedAssets>("sharedAssets") {
    val root = rootDir.resolve("../..")
    fonts.from(fileTree(root.resolve("app/fonts")) { include("*.ttf", "*-LICENSE.txt") })
    certs.from(fileTree(root.resolve("app/certs")) { include("*.pem") })
}
androidComponents { onVariants { it.sources.assets?.addGeneratedSourceDirectory(shared, SharedAssets::into) } }
