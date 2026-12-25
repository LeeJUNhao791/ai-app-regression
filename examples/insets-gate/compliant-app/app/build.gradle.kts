plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.example.checkout.compliant"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.example.checkout.compliant"
        minSdk = 26
        targetSdk = 36
        versionCode = 6
        versionName = "0.6.0-compliant-fixture"
    }

    buildFeatures {
        compose = true
    }
}
