# Rust looks up these classes and their methods by name through JNI, and calls their native methods by their
# `Java_` names.
-keep class app.theone.** { *; }

# Room makes its databases (WorkManager's) by their no-argument constructor, which R8 doesn't keep for the class alone.
-keep class * extends androidx.room.RoomDatabase { <init>(); }
