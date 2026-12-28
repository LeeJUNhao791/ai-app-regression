<template>
  <view class="checkout-page">
    <!-- Synthetic uni-app checkout page intentionally missing FLAG_SECURE and password masking -->
    <input
      id="pin_input"
      v-model="pinCode"
      placeholder="Enter wallet PIN"
      :aria-label="'Wallet card ' + cardNumber"
    />
  </view>
</template>

<script setup>
import { ref } from 'vue';
const pinCode = ref('');
const cardNumber = ref('');
</script>
