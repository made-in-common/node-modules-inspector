<script setup lang="ts">
import type { PackageNode } from 'node-modules-tools'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import GridItem from './Item.vue'

const props = defineProps<{
  packages: PackageNode[]
}>()

const CHUNK_SIZE = 100
const hasRaf = typeof requestAnimationFrame === 'function'
const renderedCount = shallowRef(hasRaf
  ? Math.min(props.packages.length, CHUNK_SIZE)
  : props.packages.length)
let rafId: number | undefined

function cancelScheduled() {
  if (rafId !== undefined && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(rafId)
    rafId = undefined
  }
}

function scheduleMore() {
  cancelScheduled()
  if (!hasRaf || renderedCount.value >= props.packages.length)
    return
  const step = () => {
    rafId = undefined
    renderedCount.value = Math.min(props.packages.length, renderedCount.value + CHUNK_SIZE)
    if (renderedCount.value < props.packages.length)
      rafId = requestAnimationFrame(step)
  }
  rafId = requestAnimationFrame(step)
}

watch(
  () => props.packages,
  (list) => {
    if (!hasRaf || list.length <= CHUNK_SIZE) {
      cancelScheduled()
      renderedCount.value = list.length
      return
    }
    if (renderedCount.value > list.length)
      renderedCount.value = list.length
    else if (renderedCount.value < CHUNK_SIZE)
      renderedCount.value = CHUNK_SIZE
    scheduleMore()
  },
  { immediate: true },
)

onScopeDispose(cancelScheduled)

const visiblePackages = computed(() =>
  renderedCount.value >= props.packages.length
    ? props.packages
    : props.packages.slice(0, renderedCount.value),
)
</script>

<template>
  <div grid="~ cols-minmax-320px gap-2">
    <GridItem
      v-for="pkg of visiblePackages"
      :key="pkg.spec"
      :pkg="pkg"
    />
  </div>
</template>
