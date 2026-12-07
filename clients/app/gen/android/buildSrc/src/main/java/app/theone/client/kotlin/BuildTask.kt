import java.io.File
import org.apache.tools.ant.taskdefs.condition.Os
import org.gradle.api.DefaultTask
import org.gradle.api.GradleException
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.TaskAction
import javax.inject.Inject
import org.gradle.process.ExecOperations

abstract class BuildTask : DefaultTask() {
    @get:Inject
    abstract val execOperations: ExecOperations

    @Input
    var rootDirRel: String? = null
    @Input
    var projectDir: String? = null
    @Input
    var target: String? = null
    @Input
    var release: Boolean? = null

    private data class TargetSpec(
        val triple: String,
        val abi: String,
        val clangPrefix: String,
        val sysrootLib: String,
    )

    private fun specFor(target: String): TargetSpec = when (target) {
        "aarch64" -> TargetSpec("aarch64-linux-android", "arm64-v8a", "aarch64-linux-android26", "aarch64-linux-android")
        "x86_64" -> TargetSpec("x86_64-linux-android", "x86_64", "x86_64-linux-android26", "x86_64-linux-android")
        "armv7" -> TargetSpec("armv7-linux-androideabi", "armeabi-v7a", "armv7a-linux-androideabi26", "arm-linux-androideabi")
        "i686" -> TargetSpec("i686-linux-android", "x86", "i686-linux-android26", "i686-linux-android")
        else -> throw GradleException("Unsupported Android Rust target: $target")
    }

    private fun findNdk(): File {
        val explicit = System.getenv("NDK_HOME") ?: System.getenv("ANDROID_NDK_HOME")
        if (!explicit.isNullOrBlank()) {
            val dir = File(explicit)
            if (dir.isDirectory) return dir
        }
        val sdk = System.getenv("ANDROID_HOME") ?: System.getenv("ANDROID_SDK_ROOT")
            ?: throw GradleException("Set NDK_HOME or ANDROID_HOME to locate the Android NDK")
        val ndkRoot = File(sdk, "ndk")
        return ndkRoot.listFiles()?.filter { it.isDirectory }?.maxByOrNull { it.name }
            ?: throw GradleException("No Android NDK found under ${ndkRoot.path}")
    }

    private fun hostTag(): String = when {
        Os.isFamily(Os.FAMILY_MAC) -> "darwin-x86_64"
        Os.isFamily(Os.FAMILY_WINDOWS) -> "windows-x86_64"
        else -> "linux-x86_64"
    }

    @TaskAction
    fun assemble() {
        val rootDirRel = rootDirRel ?: throw GradleException("rootDirRel cannot be null")
        val projectDir = projectDir ?: throw GradleException("projectDir cannot be null")
        val target = target ?: throw GradleException("target cannot be null")
        val release = release ?: throw GradleException("release cannot be null")

        val spec = specFor(target)
        val ndk = findNdk()
        val prebuilt = File(ndk, "toolchains/llvm/prebuilt/${hostTag()}")
        val bin = File(prebuilt, "bin")
        val exe = if (Os.isFamily(Os.FAMILY_WINDOWS)) ".cmd" else ""
        val cc = File(bin, "${spec.clangPrefix}-clang$exe").absolutePath
        val cxx = File(bin, "${spec.clangPrefix}-clang++$exe").absolutePath
        val ar = File(bin, "llvm-ar").absolutePath
        val ranlib = File(bin, "llvm-ranlib").absolutePath

        val crateDir = File(projectDir, rootDirRel).canonicalFile
        val workspaceRoot = crateDir.parentFile.parentFile
        val cargoTargetDir = System.getenv("CARGO_TARGET_DIR")?.takeIf { it.isNotBlank() }
            ?.let(::File) ?: File(workspaceRoot, "target")
        val profile = if (release) "release" else "debug"
        val tripleUnderscore = spec.triple.replace('-', '_')
        val tripleUpper = tripleUnderscore.uppercase()

        val args = mutableListOf("build", "--lib", "--target", spec.triple)
        if (release) args.add("--release")

        execOperations.exec {
            workingDir(crateDir)
            executable("cargo")
            args(args)
            environment("CARGO_TARGET_${tripleUpper}_LINKER", cc)
            environment("CC_$tripleUnderscore", cc)
            environment("CXX_$tripleUnderscore", cxx)
            environment("AR_$tripleUnderscore", ar)
            environment("RANLIB_$tripleUnderscore", ranlib)
            val existingRustflags = System.getenv("CARGO_TARGET_${tripleUpper}_RUSTFLAGS").orEmpty()
            val pageAlign = "-C link-arg=-Wl,-z,max-page-size=16384"
            environment(
                "CARGO_TARGET_${tripleUpper}_RUSTFLAGS",
                if (existingRustflags.contains("max-page-size")) existingRustflags else "$existingRustflags $pageAlign".trim()
            )
        }.assertNormalExitValue()

        val jniDir = File(projectDir, "src/main/jniLibs/${spec.abi}")
        jniDir.mkdirs()

        val libApp = File(cargoTargetDir, "${spec.triple}/$profile/libapp.so")
        if (!libApp.isFile) throw GradleException("Expected built library at ${libApp.path}")
        libApp.copyTo(File(jniDir, "libapp.so"), overwrite = true)

        val cxxLib = File(prebuilt, "sysroot/usr/lib/${spec.sysrootLib}/libc++_shared.so")
        if (cxxLib.isFile) {
            cxxLib.copyTo(File(jniDir, "libc++_shared.so"), overwrite = true)
        }
    }
}
