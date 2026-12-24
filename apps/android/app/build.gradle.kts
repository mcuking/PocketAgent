plugins {
    id("com.android.application")
}

android {
    namespace = "com.mcuking.pocketagent"
    compileSdk = 37

    defaultConfig {
        applicationId = "com.mcuking.pocketagent"
        minSdk = 26
        targetSdk = 36
        versionCode = 11
        versionName = "0.6.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {}
