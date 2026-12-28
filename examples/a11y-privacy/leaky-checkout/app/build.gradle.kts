plugins {
    id("com.android.application")
}

android {
    namespace = "com.example.payguard"
    compileSdk = 36
    defaultConfig {
        applicationId = "com.example.payguard"
        minSdk = 26
        targetSdk = 36
    }
    buildFeatures {
        compose = true
    }
}
