<script setup lang="ts">
import type { HierarchyLink, HierarchyNode } from 'd3-hierarchy'
import type { PackageNode } from 'node-modules-tools'
import type { HighlightMode } from '../../state/highlight'
import type { ComputedPayload } from '../../state/payload'
import { onKeyPressed, useEventListener, useMagicKeys } from '@vueuse/core'
import { hierarchy, tree } from 'd3-hierarchy'
import { linkHorizontal, linkVertical } from 'd3-shape'
import { computed, nextTick, onMounted, reactive, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useZoomElement } from '../../composables/zoomElement'
import { selectedNode } from '../../state/current'
import { getCompareHighlight } from '../../state/highlight'
import { payloads } from '../../state/payload'
import { query } from '../../state/query'
import { settings } from '../../state/settings'
import { isSidepanelCollapsed } from '../../state/ui'
import UiTimeoutView from '../ui/TimeoutView.vue'
import GraphDot from './Dot.vue'
import GraphNode from './Node.vue'

const { payload, rootPackages, highlightMode } = defineProps<{
  payload: ComputedPayload
  rootPackages: PackageNode[]
  highlightMode?: HighlightMode
}>()

interface Link extends HierarchyLink<PackageNode> {
  id: string
  d: string
  isPeer: boolean
}

interface RenderLink extends Link {
  color: string
}

interface RenderNode {
  node: HierarchyNode<PackageNode>
  style: {
    left: string
    top: string
    minWidth?: string
  }
}

const svgLinks = useTemplateRef<SVGSVGElement>('svgLinks')
const svgLinksActive = useTemplateRef<SVGSVGElement>('svgLinksActive')
const container = useTemplateRef<HTMLDivElement>('container')
const screenshotTarget = useTemplateRef<HTMLDivElement>('screenshotTarget')

const width = ref(window.innerWidth)
const height = ref(window.innerHeight)

const renderNodes = shallowRef<RenderNode[]>([])
const links = shallowRef<Link[]>([])
const nodesMap = shallowRef(new Map<string, HierarchyNode<PackageNode>>())
const linksMap = shallowRef(new Map<string, Link>())

const ZOOM_MIN = 0.2
const ZOOM_MAX = 2
const { control } = useMagicKeys()
const { scale, zoomIn, zoomOut } = useZoomElement(container, {
  wheel: control,
  scaleDefault: 0.8,
  scaleMin: ZOOM_MIN,
  scaleMax: ZOOM_MAX,
  scaleStep: 0.1,
})

onKeyPressed(['-', '_'], (e) => {
  if (e.ctrlKey)
    zoomOut()
})

onKeyPressed(['=', '+'], (e) => {
  if (e.ctrlKey)
    zoomIn()
})

const nodesRefMap = new Map<string, HTMLDivElement>()

const SPACING = reactive({
  width: computed(() => settings.value.graphRender === 'normal'
    ? 300
    : 10),
  height: computed(() => settings.value.graphRender === 'normal'
    ? 30
    : 20),
  linkOffset: computed(() => settings.value.graphRender === 'normal'
    ? 20
    : 0),
  margin: computed(() => 800),
  gap: computed(() => settings.value.graphRender === 'normal'
    ? 150
    : 100),
})

/**
 * Shift the focus point away from the container's center, in screen pixels.
 * The side panel (`panel/Nav.vue`, `left-4 w-100`) floats over the canvas, so a
 * node centered in the scroll container lands behind it. Pushing the focus point
 * right by half of the panel's footprint centers the node in what's visible.
 */
const SIDEPANEL_FOOTPRINT = 16 + 400
const focusOffset = computed(() => ({
  x: isSidepanelCollapsed.value
    ? 0
    : SIDEPANEL_FOOTPRINT / 2,
}))

function calculateGraph() {
  // Unset the canvas size, and recalculate again after nodes are rendered
  width.value = window.innerWidth
  height.value = window.innerHeight

  const seen = new Set<PackageNode>()
  const root = hierarchy<PackageNode>(
    { name: '~root', spec: '~root' } as any,
    (node) => {
      if (node.name === '~root') {
        rootPackages.forEach(x => seen.add(x))
        return rootPackages
      }
      const children = payload.dependencies(node)
        .filter(x => !seen.has(x))
        .sort((a, b) => a.depth - b.depth || payload.flatDependencies(b).length - payload.flatDependencies(a).length)
      children.forEach(x => seen.add(x))
      return children
    },
  )

  // Calculate the layout
  const layout = tree<PackageNode>()
    .nodeSize([SPACING.height, SPACING.width + SPACING.gap])
  layout(root)

  // Rotate the graph from top-down to left-right
  const _nodes = root.descendants()
  for (const node of _nodes) {
    [node.x, node.y] = [node.y! - SPACING.width, node.x!]
  }

  // Offset the graph and adding margin
  let minX = Infinity
  let minY = Infinity
  for (const node of _nodes) {
    if (node.x! < minX)
      minX = node.x!
    if (node.y! < minY)
      minY = node.y!
  }
  if (minX < SPACING.margin) {
    const offsetX = Math.abs(minX) + SPACING.margin
    for (const node of _nodes)
      node.x! += offsetX
  }
  if (minY < SPACING.margin) {
    const offsetY = Math.abs(minY) + SPACING.margin
    for (const node of _nodes)
      node.y! += offsetY
  }

  const isNormalRender = settings.value.graphRender === 'normal'
  const minWidth = isNormalRender
    ? `${SPACING.width}px`
    : undefined
  const _renderNodes: RenderNode[] = []
  const _nodesMap = new Map<string, HierarchyNode<PackageNode>>()
  for (const node of _nodes) {
    _nodesMap.set(node.data.spec, node)
    if (node.data.spec !== '~root') {
      _renderNodes.push({
        node,
        style: {
          left: `${node.x}px`,
          top: `${node.y}px`,
          minWidth,
        },
      })
    }
  }
  renderNodes.value = _renderNodes
  nodesMap.value = _nodesMap

  const _links: Link[] = []
  const _linksMap = new Map<string, Link>()
  for (const rawLink of root.links()) {
    if (rawLink.source.data.name === '~root')
      continue
    const link = createLink(rawLink.source, rawLink.target)
    _linksMap.set(link.id, link)
    _links.push(link)
  }

  // Add additional links from root packages
  const rootSet = new Set(rootPackages)
  for (const pkg of rootPackages) {
    for (const dep of payload.dependencies(pkg)) {
      if (rootSet.has(dep))
        continue
      const id = `${pkg.spec}|${dep.spec}`
      if (!_linksMap.has(id)) {
        const source = _nodesMap.get(pkg.spec)!
        const target = _nodesMap.get(dep.spec)!
        const link = createLink(source, target, id)
        _linksMap.set(id, link)
        _links.push(link)
      }
    }
  }

  linksMap.value = _linksMap
  links.value = _links

  nextTick(() => {
    width.value = (container.value!.scrollWidth / scale.value + SPACING.margin)
    height.value = (container.value!.scrollHeight / scale.value + SPACING.margin)

    if (query.selected)
      focusOn(query.selected, false, focusOffset.value)
    else if (payload.packages[0])
      focusOn(payload.packages[0].spec, false, { x: focusOffset.value.x - 1100, y: 0 })
  })
}

const isGrabbing = shallowRef(false)
function handleDragingScroll() {
  let x = 0
  let y = 0
  const SCROLLBAR_THICKNESS = 20

  useEventListener(container, 'mousedown', (e) => {
    // prevent dragging when clicking on scrollbar
    const rect = container.value!.getBoundingClientRect()
    const distRight = rect.right - e.clientX
    const distBottom = rect.bottom - e.clientY
    if (distRight <= SCROLLBAR_THICKNESS || distBottom <= SCROLLBAR_THICKNESS) {
      return
    }

    isGrabbing.value = true
    x = container.value!.scrollLeft + e.pageX
    y = container.value!.scrollTop + e.pageY
  })
  useEventListener('mouseleave', () => isGrabbing.value = false)
  useEventListener('mouseup', () => isGrabbing.value = false)
  useEventListener('mousemove', (e) => {
    if (!isGrabbing.value)
      return
    e.preventDefault()
    container.value!.scrollLeft = x - e.pageX
    container.value!.scrollTop = y - e.pageY
  })
}

async function takeScreenshot() {
  const { domToPng } = await import('modern-screenshot')
  const dataUrl = await domToPng(screenshotTarget.value!)
  const link = document.createElement('a')
  link.download = 'node-modules-inspector.png'
  link.href = dataUrl
  link.click()
}

const baseLinks = computed<RenderLink[]>(() =>
  links.value.map(link => ({
    ...link,
    color: getLinkColor(link.source.data, link.target.data),
  })),
)

const additionalLinks = computed<RenderLink[]>(() => {
  if (!query.selected)
    return []
  const _nodesMap = nodesMap.value
  const _linksMap = linksMap.value
  const selected = _nodesMap.get(query.selected)
  if (!selected)
    return []
  const result: RenderLink[] = []

  for (const dep of selected.data.dependencies) {
    const id = `${selected.data.spec}|${dep}`
    if (_linksMap.has(id))
      continue
    const target = _nodesMap.get(dep)
    if (target) {
      const link = createLink(selected, target, id)
      result.push({
        ...link,
        color: getLinkColor(selected.data, target.data),
      })
    }
  }

  for (const dep of selected.data.dependents) {
    const id = `${dep}|${selected.data.spec}`
    if (_linksMap.has(id))
      continue
    const source = _nodesMap.get(dep)
    if (source) {
      const link = createLink(source, selected, id)
      result.push({
        ...link,
        color: getLinkColor(source.data, selected.data),
      })
    }
  }
  return result
})

const activeLinks = computed<Link[]>(() => {
  const selected = selectedNode.value
  if (!selected || !query.selected || query.selected.startsWith('~'))
    return []
  const flatDeps = payloads.available.flatDependenciesSet(selected)
  const flatDependents = payloads.available.flatDependentsSet(selected)
  const isRelatedNode = (pkg: PackageNode) =>
    selected === pkg || flatDeps.has(pkg) || flatDependents.has(pkg)
  return [
    ...links.value.filter(link => isRelatedNode(link.source.data) && isRelatedNode(link.target.data)),
    ...additionalLinks.value,
  ]
})

/**
 * Scroll the node of `spec` to the center of the canvas.
 *
 * `offset` moves the focus point off that center, in screen pixels - positive
 * `x` moves the node right, positive `y` moves it down. It is applied in screen
 * space, so it is independent of the current zoom `scale`.
 */
function focusOn(spec: string, animated = true, offset: { x?: number, y?: number } = {}) {
  const el = nodesRefMap.get(spec)
  const root = container.value
  if (!el || !root)
    return

  const elRect = el.getBoundingClientRect()
  const rootRect = root.getBoundingClientRect()

  // Distance from the element to the center of the container, in screen pixels.
  // Scrolling by that amount is 1:1 with the visual shift, transform included.
  root.scrollTo({
    left: root.scrollLeft + (elRect.left - rootRect.left) - (rootRect.width - elRect.width) / 2 - (offset.x ?? 0),
    top: root.scrollTop + (elRect.top - rootRect.top) - (rootRect.height - elRect.height) / 2 - (offset.y ?? 0),
    behavior: animated ? 'smooth' : 'instant',
  })
}

function setNodeRef(spec: string, el: any) {
  const domEl = el?.$el
  if (domEl)
    nodesRefMap.set(spec, domEl)
  else
    nodesRefMap.delete(spec)
}

const createLinkHorizontal = linkHorizontal()
  .x(d => d[0])
  .y(d => d[1])

const createLinkVertical = linkVertical()
  .x(d => d[0])
  .y(d => d[1])

function generateLink(source: HierarchyNode<PackageNode>, target: HierarchyNode<PackageNode>): string {
  if (target.x! <= source.x!) {
    return createLinkVertical({
      source: [source.x! + SPACING.width / 2 - SPACING.linkOffset, source.y!],
      target: [target.x! - SPACING.width / 2 + SPACING.linkOffset, target.y!],
    }) || ''
  }
  return createLinkHorizontal({
    source: [source.x! + SPACING.width / 2 - SPACING.linkOffset, source.y!],
    target: [target.x! - SPACING.width / 2 + SPACING.linkOffset, target.y!],
  }) || ''
}

/**
 * A link is a peer-dependency edge when its target is listed in the source's
 * `peerDependencies` set (populated by the registry resolver). Rendered dashed.
 */
function createLink(source: HierarchyNode<PackageNode>, target: HierarchyNode<PackageNode>, id = `${source.data.spec}|${target.data.spec}`): Link {
  return {
    id,
    source,
    target,
    d: generateLink(source, target),
    isPeer: !!source.data.peerDependencies?.has(target.data.spec),
  }
}

function getLinkColor(source: PackageNode, target: PackageNode) {
  if (!highlightMode)
    return 'stroke-#8882'

  const s = getCompareHighlight(source)
  const t = getCompareHighlight(target)
  const key = s === t
    ? s
    : s === 'both'
      ? t
      : t === 'both'
        ? s
        : 'none'
  if (key === 'a')
    return 'stroke-yellow5:30'
  if (key === 'b')
    return 'stroke-purple5:30'
  if (key === 'both')
    return 'stroke-pink5:30'
  return 'stroke-#8882'
}

const hasPeerLinks = computed(() =>
  links.value.some(l => l.isPeer) || additionalLinks.value.some(l => l.isPeer),
)

function toggleRender() {
  settings.value.graphRender = settings.value.graphRender === 'normal'
    ? 'dots'
    : 'normal'
}

onMounted(() => {
  handleDragingScroll()

  watch(
    () => [payload.packages, settings.value.graphRender],
    calculateGraph,
    { immediate: true },
  )

  watch(
    () => query.selected,
    () => {
      if (query.selected)
        focusOn(query.selected, true, focusOffset.value)
    },
    { flush: 'post' },
  )
})
</script>

<template>
  <div
    ref="container"
    w-screen h-screen of-scroll relative select-none
    :class="isGrabbing ? 'cursor-grabbing' : ''"
  >
    <div
      flex="~ items-center justify-center"
      :style="{ transform: `scale(${scale})`, transformOrigin: '0 0' }"
    >
      <div class="bg-dots" pointer-events-none z-graph-bg absolute left-0 top-0 :style="{ width: `${width}px`, height: `${height}px` }" />
      <div ref="screenshotTarget" :style="{ minWidth: `${width * scale}px`, minHeight: `${height * scale}px` }">
        <svg ref="svgLinks" pointer-events-none absolute left-0 top-0 z-graph-link :width="width" :height="height" data-a11y-skip>
          <g>
            <path
              v-for="link of baseLinks"
              :key="link.id"
              v-memo="[link.d, link.color, link.isPeer]"
              :d="link.d"
              :class="link.color"
              :stroke-dasharray="link.isPeer ? '4 4' : undefined"
              fill="none"
            />
          </g>
          <g v-if="additionalLinks.length">
            <path
              v-for="link of additionalLinks"
              :key="link.id"
              v-memo="[link.d, link.color, link.isPeer]"
              :d="link.d"
              :class="link.color"
              :stroke-dasharray="link.isPeer ? '4 4' : undefined"
              fill="none"
            />
          </g>
        </svg>
        <svg ref="svgLinksActive" pointer-events-none absolute left-0 top-0 z-graph-link-active :width="width" :height="height" data-a11y-skip>
          <g>
            <path
              v-for="link of activeLinks"
              :key="link.id"
              v-memo="[link.d, link.isPeer]"
              :d="link.d"
              :stroke-dasharray="link.isPeer ? '4 4' : undefined"
              fill="none"
              class="stroke-primary:75"
            />
          </g>
        </svg>
        <component
          :is="settings.graphRender === 'normal' ? GraphNode : GraphDot"
          v-for="item of renderNodes"
          :key="item.node.data.spec"
          :ref="(el: any) => setNodeRef(item.node.data.spec, el)"
          v-memo="[item.style, settings.graphRender, highlightMode]"
          :pkg="item.node.data"
          :highlight-mode="highlightMode"
          :style="item.style"
        />
      </div>
    </div>

    <div
      fixed right-4 bottom-4 z-panel-nav flex="~ col gap-2 items-end"
    >
      <div
        v-if="hasPeerLinks"
        bg-glass rounded-lg border border-base shadow px3 py2
        flex="~ gap-2 items-center" text-xs op-fade
      >
        <svg width="22" height="8" class="flex-none">
          <line x1="0" y1="4" x2="22" y2="4" stroke="currentColor" stroke-width="1.5" stroke-dasharray="4 4" />
        </svg>
        <span>peer dependency</span>
      </div>

      <div w-10 flex="~ items-center justify-center">
        <UiTimeoutView :content="`${Math.round(scale * 100)}%`" class="text-sm" />
      </div>

      <div bg-glass rounded-full border border-base shadow>
        <button
          v-tooltip.left="'Zoom In (Ctrl + =)'"
          :disabled="scale >= ZOOM_MAX"
          w-10 h-10 rounded-full hover:bg-hover op-fade
          hover:op100 disabled:op20 disabled:bg-none
          disabled:cursor-not-allowed
          flex="~ items-center justify-center"
          title="Zoom In (Ctrl + =)"
          @click="zoomIn()"
        >
          <div i-ph-magnifying-glass-plus-duotone />
        </button>
        <button
          v-tooltip.left="'Zoom Out (Ctrl + -)'"
          :disabled="scale <= ZOOM_MIN"
          w-10 h-10 rounded-full hover:bg-hover op-fade hover:op100
          disabled:op20 disabled:bg-none disabled:cursor-not-allowed
          flex="~ items-center justify-center"
          title="Zoom Out (Ctrl + -)"
          @click="zoomOut()"
        >
          <div i-ph-magnifying-glass-minus-duotone />
        </button>
      </div>

      <div bg-glass rounded-full border border-base shadow>
        <button
          v-tooltip.left="'Toggle Graph Render Mode'"
          w-10 h-10 rounded-full hover:bg-hover op-fade hover:op100
          flex="~ items-center justify-center"
          title="Toggle Graph Render Mode"
          @click="toggleRender"
        >
          <div v-if="settings.graphRender === 'dots'" i-ph-dots-nine-duotone />
          <div v-else i-ph-dresser-duotone />
        </button>
      </div>

      <div bg-glass rounded-full border border-base shadow>
        <button
          v-tooltip.left="'Download Screenshot as PNG'"
          w-10 h-10 rounded-full hover:bg-hover op-fade hover:op100
          flex="~ items-center justify-center"
          title="Download Screenshot as PNG"
          @click="takeScreenshot"
        >
          <div i-ph-download-duotone />
        </button>
      </div>
    </div>
  </div>
</template>
