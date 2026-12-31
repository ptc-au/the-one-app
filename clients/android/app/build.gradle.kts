plugins { id("com.android.application") }

android {
    namespace = "dev.drevan.one.v2"
    compileSdk = 37
    defaultConfig {
        applicationId = "dev.drevan.one.v2"
        minSdk = 28
        targetSdk = 37
        versionCode = 1
        versionName = "2.0"
        // Blood builds for no other phones.
        ndk { abiFilters += "arm64-v8a" }
    }
    buildFeatures { buildConfig = true }
}

/** The fonts, and the images that the screens name, which the iPhone app has too. */
abstract class SharedAssets : DefaultTask() {
    @get:InputFiles abstract val fonts: ConfigurableFileCollection
    @get:InputFiles abstract val marks: ConfigurableFileCollection
    @get:OutputDirectory abstract val into: DirectoryProperty
    @get:Inject abstract val files: FileSystemOperations

    @TaskAction fun copy() {
        files.sync {
            into(this@SharedAssets.into)
            from(fonts) { into("fonts") }
            // `ph-bank.imageset/bank@3x.png` is `ph-bank`.
            from(marks) { eachFile { relativePath = RelativePath(true, "marks", file.parentFile.name.removeSuffix(".imageset") + ".png") } }
            includeEmptyDirs = false
        }
    }
}
val shared = tasks.register<SharedAssets>("sharedAssets") {
    val root = rootDir.resolve("../..")
    fonts.from(fileTree(root.resolve("shell/fonts")) { include("*.ttf") }, fileTree(root.resolve("shell-ios/preview/icons")) { include("*.ttf") })
    marks.from(fileTree(root.resolve("clients/ios/Assets.xcassets")) { include("*.imageset/*.png") })
}
androidComponents { onVariants { it.sources.assets?.addGeneratedSourceDirectory(shared, SharedAssets::into) } }

dependencies {
    implementation("androidx.activity:activity-ktx:1.13.0")
    implementation("androidx.customview:customview:1.2.0")
    implementation("androidx.webkit:webkit:1.18.0")
    implementation("com.google.android.material:material:1.14.0")
    implementation("androidx.work:work-runtime:2.12.0")
    implementation("com.google.android.gms:play-services-mlkit-document-scanner:16.0.0")
    implementation("com.squareup.okhttp3:okhttp:5.5.1")
}
