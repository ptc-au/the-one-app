import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("rust")
    id("com.google.gms.google-services")
}

android {
    compileSdk = 37
    namespace = "app.theone.client"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        // A network's own app (`tooling/android-bundle`) is this build with its application ID; the classes keep their
        // package, which the Rust finds them by.
        applicationId = providers.gradleProperty("applicationId").getOrElse("app.theone.client")
        minSdk = 26
        targetSdk = 37
        // The build's name, as `tooling/version` says it, and its number, its count of commits, which Google Play takes as
        // its version code.
        // A release names its build (`ONE_BUILD`): the Play job checks the network's repo out inside this one, which
        // `tooling/version` would call dirty.
        val build = providers.environmentVariable("ONE_BUILD").orElse(
            providers.exec { commandLine("sh", rootProject.file("../../../../tooling/version").path) }.standardOutput.asText
        ).get().trim()
        versionCode = build.substringAfter('+').substringBefore('.').toInt()
        versionName = build
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        // The code is shrunk and obfuscated only in the Play bundle (`-Pminify`, `tooling/android-bundle`). Each network's
        // APK is made from the plain release with apktool (`tooling/android-apk`), which can't build again resources R8
        // shrank (attributes it took out that styles still name). Rust finds the app's classes by their names through
        // JNI, so `proguard-rules.pro` keeps them.
        getByName("release") {
            isMinifyEnabled = providers.gradleProperty("minify").isPresent
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
        compose = true
    }
    // A network's name, icon, app links and address, over the plain build's (`tooling/android-bundle`).
    providers.gradleProperty("networkOverlay").orNull?.let { overlay ->
        sourceSets["release"].res.srcDir("$overlay/res")
        sourceSets["release"].assets.srcDir("$overlay/assets")
        sourceSets["release"].manifest.srcFile("$overlay/AndroidManifest.xml")
    }
    // An app's native window, drawn by the renderer crate: its view, and Flutter's keyboard bridge.
    sourceSets["main"].java.srcDir("../../../renderer/android/src/main/java")
    // The paths of the network's links that finish in the browser, which the edge says to iOS (`Links.kt`).
    sourceSets["main"].assets.srcDir("../../../../../core/edge/sign-in/links")
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    // Passkeys the app uses and makes itself (`NativeHost.passkey`): Credential Manager, and Google Play services' provider
    // for Android before 14.
    implementation("androidx.credentials:credentials:1.6.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.6.0")
    implementation("androidx.appcompat:appcompat:1.8.0")
    implementation("androidx.activity:activity-ktx:1.13.0")
    implementation("com.google.android.material:material:1.14.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    // An app's `scanDocuments`: Google Play services' own document scanner, which needs no camera permission.
    implementation("com.google.android.gms:play-services-mlkit-document-scanner:16.0.0")
    // An app's `detectText`: Google Play services' own text recognizer, which downloads its model through Play services
    // (the manifest has it fetched as the app installs), so the app stays small.
    implementation("com.google.android.gms:play-services-mlkit-text-recognition:19.0.1")
    // An app's `scanCode`: Google Play services' own code scanner, which needs no camera permission either.
    implementation("com.google.android.gms:play-services-code-scanner:16.1.0")
    // The app's own messaging service (Notifications.kt), at the version the push plugin brings.
    implementation(platform("com.google.firebase:firebase-bom:34.7.0"))
    implementation("com.google.firebase:firebase-messaging")
    // The home-screen widgets (Widgets.kt): Jetpack's way to draw them in Compose, which Android otherwise takes only
    // as RemoteViews.
    implementation("androidx.glance:glance-appwidget:1.2.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}
