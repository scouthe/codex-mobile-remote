import { createRouter, createWebHashHistory } from 'vue-router'

const EmptyRouteView = {
  render: () => null,
}

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/windows-view', name: 'windows-view', component: EmptyRouteView },
    { path: '/hosts/:hostId?/:threadId?', name: 'hosts', component: EmptyRouteView },
    { path: '/dsh', name: 'dsh-home', component: EmptyRouteView },
    { path: '/dsh/session/:sessionId', redirect: '/dsh' },
    { path: '/dsh/native', redirect: '/dsh' },
    {
      path: '/',
      name: 'home',
      component: EmptyRouteView,
    },
    {
      path: '/thread/:threadId',
      name: 'thread',
      component: EmptyRouteView,
    },
    {
      path: '/skills',
      name: 'skills',
      component: EmptyRouteView,
    },
    {
      path: '/phone-agent',
      name: 'phone-agent',
      component: EmptyRouteView,
    },
    {
      path: '/automations',
      name: 'automations',
      component: EmptyRouteView,
    },
    {
      path: '/new-thread',
      redirect: { name: 'home' },
    },
    { path: '/:pathMatch(.*)*', redirect: { name: 'home' } },
  ],
})

export default router
