plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.example.checkout.edge"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.example.checkout.edge"
        minSdk = 26
        targetSdk = 36
        versionCode = 6
        versionName = "0.6.0-broken-fixture"
    }

    buildFeatures {
        compose = true
    }
}
