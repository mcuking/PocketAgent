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
        versionCode = 13
        versionName = "0.7.1"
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
