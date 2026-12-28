<template>
  <view class="checkout-page">
    <input
      id="pin_input"
      v-model="pinCode"
      :password="true"
      aria-hidden="true"
      placeholder="Enter wallet PIN"
      aria-label="Wallet PIN input"
    />
  </view>
</template>

<script setup>
import { onMounted, ref } from 'vue';
const pinCode = ref('');

onMounted(() => {
  if (typeof plus !== 'undefined' && plus.android) {
    const activity = plus.android.runtimeMainActivity();
    const LayoutParams = plus.android.importClass('android.view.WindowManager$LayoutParams');
    activity.getWindow().addFlags(LayoutParams.FLAG_SECURE);
  }
  if (typeof uni !== 'undefined' && uni.setVisualEffectOnCapture) {
    uni.setVisualEffectOnCapture({ visualEffect: 'hidden' });
  }
});
</script>
