export default {
  id: "carnival.models",
  async setup(ctx) {
    await ctx.session.hook("experimental.model.resolve", async (event) => {
      if (!event.agent.startsWith("carnival-")) return

      const { data: agent } = await ctx.agent.get({ agentID: event.agent })
      const model = agent.model
      if (!model) return

      if (event.model.providerID !== model.providerID || event.model.id !== model.id) {
        // OpenCode rejects cross-provider rewrites rather than sending the request to the selected provider.
        event.model = model
      }
    })
  },
}
