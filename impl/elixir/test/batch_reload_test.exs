defmodule NorthTalk.BatchReloadTest do
  use ExUnit.Case, async: true
  alias NorthTalk.{HostError, PreparedReload, Result, TestTransport, TestWire}

  @old "script variable n = 57\non readIt\n return n\nend readIt"
  @doors %{name: "doors", source: "script variable n = 1\non readIt\n return n + 2\nend readIt"}
  @weather %{name: "weather", source: "on readIt\n return 9\nend readIt"}
  @prompt "on question\n ask api to hold and wait\n return it\nend question"

  defmodule Prompt do
    use NorthTalk.Capability, name: "prompt"
    operation("later", mode: :suspending, result: "number", cost: 1)

    def later([], call) do
      send(call.binding, {:task, self()})

      receive do
        :answer -> {:ok, 42}
      end
    end

    def release(release), do: send(release.binding, {:released, release.reason})

    operation("hold", mode: :suspending, result: "number", cost: 1)

    def hold([], call) do
      send(call.binding, {:holding, self()})
      {:defer, :answer}
    end
  end

  defp setup_group(opts) do
    owner = start_supervised!({NorthTalk, opts})
    g = NorthTalk.new_group!(owner, "g", [])
    NorthTalk.load!(g, "doors", @old, [])
    NorthTalk.load!(g, "weather", "", [])
    NorthTalk.define_capability!(owner, Prompt)
    api = NorthTalk.grant!(owner, Prompt, binding: self())
    NorthTalk.load!(g, "prompt", @prompt, grants: %{"api" => api})
    g
  end

  defp deferred(owner) do
    assert_receive {:holding, pid}
    ref = Process.monitor(pid)
    assert_receive {:DOWN, ^ref, _, _, _}
    assert :sys.get_state(owner).deferred[:answer]
  end

  test "a prepared decision survives the death of its caller and leaves other Groups responsive" do
    g = setup_group(drive: :auto)
    other = NorthTalk.new_group!(g.owner, "other", [])
    NorthTalk.load!(other, "doors", @old, [])
    caller = Task.async(fn -> NorthTalk.request(g, "prompt", "question") end)
    deferred(g.owner)

    assert %{status: :refused, findings: [%{"kind" => "load"} | _]} =
             NorthTalk.preflight_reload!(g, [@doors, %{@weather | source: "on broken"}])

    %{plan: plan} = NorthTalk.preflight_reload!(g, [@weather, @doors])
    assert {:error, %HostError{code: "invalid value"}} = NorthTalk.prepare_reload(other, plan, "lost")
    {_, ref} = spawn_monitor(fn -> NorthTalk.prepare_reload!(g, plan, "lost") end)
    assert_receive {:DOWN, ^ref, _, _, :normal}
    assert %PreparedReload{carried: [%{variable: "n", value: 57}]} = a = NorthTalk.reload_attempt!(g, "lost")
    assert :ok = NorthTalk.answer(g.owner, :answer, 42)
    assert {:error, :unknown_ref} = NorthTalk.answer(g.owner, :answer, 42)
    assert {:error, %HostError{code: "reload busy"}} = NorthTalk.pump(g)
    assert {:error, %HostError{code: "reload busy"}} = NorthTalk.request_pump(g, "doors", "readIt")
    assert {:error, %HostError{code: "reload busy"}} = NorthTalk.save(g)
    assert {:error, %HostError{code: "reload busy"}} = NorthTalk.release_reload_attempt(g, "lost")
    assert {:ok, %Result{value: 57}} = NorthTalk.request(other, "doors", "readIt")
    refute Task.yield(caller, 10)
    assert %{status: :aborted} = NorthTalk.abort!(a)
    assert {:ok, %Result{value: 42}} = Task.await(caller)
    b = NorthTalk.prepare_reload!(g, plan, "retry")
    assert %{status: :aborted} = NorthTalk.abort!(a)
    assert {:error, %HostError{code: "reload busy"}} = NorthTalk.deliver(g, "doors", "readIt")
    assert %{changed: ["doors", "weather"], reports: [_, _]} = result = NorthTalk.publish!(b)
    assert ^result = NorthTalk.publish!(b)
    assert ^result = NorthTalk.reload_attempt!(g, "retry")
    assert {:error, _} = NorthTalk.abort(b)
    assert :ok = NorthTalk.release_reload_attempt(g, "retry")
    assert {:error, _} = NorthTalk.publish(b)
    assert {:ok, %Result{value: 59}} = NorthTalk.request(g, "doors", "readIt")
    refute_received {:holding, _}
  end

  test "the original prompt caller survives refusal, rollback and retry with a queued answer" do
    g = setup_group(drive: :manual)
    prompt = NorthTalk.send_request!(g, "prompt", "question", [])
    delivery = prompt.delivery
    caller = Task.async(fn -> NorthTalk.await!(prompt, 5_000) end)
    NorthTalk.pump!(g, [])
    deferred(g.owner)
    first = NorthTalk.send_request!(g, "doors", "readIt", [])
    assert :ok = NorthTalk.answer(g.owner, :answer, 42)
    second = NorthTalk.send_request!(g, "doors", "readIt", [])

    assert %{status: :refused} = NorthTalk.preflight_reload!(g, [@doors, %{@weather | source: "on broken"}])
    %{plan: plan} = NorthTalk.preflight_reload!(g, [@doors, @weather])
    NorthTalk.prepare_reload!(g, plan, "rollback") |> NorthTalk.abort!()
    assert {:error, %HostError{code: "timeout"}} = NorthTalk.await(prompt, 0)
    NorthTalk.prepare_reload!(g, plan, "retry") |> NorthTalk.publish!()
    assert {:error, %HostError{code: "timeout"}} = NorthTalk.await(prompt, 0)

    reports = NorthTalk.pump!(g, []).reports
    assert %Result{delivery: ^delivery, value: 42} = Task.await(caller)
    for r <- [first, second], do: assert(%Result{value: 59} = NorthTalk.await!(r, 100))
    assert Enum.count(reports, &(&1["kind"] == "run end" and &1["delivery"] == delivery)) == 1
    refute_received {:holding, _}
  end

  test "a refused deferred answer can be retried while requests stay queued" do
    intercept = fn _, bytes, next ->
      if TestWire.decode(bytes)["m"] == "answer" and !Process.put(:refused, true), do: {:refused, :oom}, else: next.()
    end

    g = setup_group(drive: :manual, transport: TestTransport, on_exchange: intercept)
    prompt = NorthTalk.send_request!(g, "prompt", "question", [])
    NorthTalk.pump!(g, [])
    deferred(g.owner)
    first = NorthTalk.send_request!(g, "doors", "readIt", [])
    second = NorthTalk.send_request!(g, "doors", "readIt", [])
    %{plan: plan} = NorthTalk.preflight_reload!(g, [@weather, @doors])
    a = NorthTalk.prepare_reload!(g, plan, "a")
    assert {:error, %HostError{code: "refused"}} = NorthTalk.answer(g.owner, :answer, 42)
    assert :ok = NorthTalk.answer(g.owner, :answer, 42)
    NorthTalk.abort!(a)
    NorthTalk.prepare_reload!(g, plan, "b") |> NorthTalk.publish!()
    NorthTalk.pump!(g, [])
    assert %Result{value: 42} = NorthTalk.await!(prompt, 100)
    for r <- [first, second], do: assert(%Result{value: 59} = NorthTalk.await!(r, 100))
  end

  test "a stale plan leaves the attempt id available for a fresh review" do
    g = setup_group(drive: :manual)
    plan = NorthTalk.preflight_reload!(g, [@doors]).plan
    NorthTalk.reload!(g, "doors", @old <> "\n", [])
    assert %{status: :stale, findings: [%{"kind" => "identity"} | _]} = NorthTalk.prepare_reload!(g, plan, "tx")
    assert {:error, _} = NorthTalk.reload_attempt(g, "tx")
    fresh = NorthTalk.preflight_reload!(g, [@doors]).plan
    assert %{status: :published} = NorthTalk.prepare_reload!(g, fresh, "tx") |> NorthTalk.publish!()
  end

  test "close frees a reserved guest Group and invalidates its handles" do
    me = self()

    intercept = fn _, bytes, next ->
      reply = next.()
      if TestWire.decode(bytes)["m"] == "drop-group", do: send(me, {:dropped, reply})
      reply
    end

    g = setup_group(drive: :manual, transport: TestTransport, on_exchange: intercept)
    a = NorthTalk.prepare_reload!(g, NorthTalk.preflight_reload!(g, []).plan, "close")
    assert :ok = NorthTalk.close_group(g)
    assert_receive {:dropped, {:ok, reply}}
    assert Jason.decode!(reply)["ok"]
    assert {:error, %HostError{code: "group closed"}} = NorthTalk.publish(a)
    assert {:error, _} = NorthTalk.new_group(g.owner, "g", [])
  end

  test "a task completion survives a refused frame and publication releases Grants once" do
    me = self()

    intercept = fn _, bytes, next ->
      if TestWire.decode(bytes)["m"] == "answer" and !Process.put(:refused, true) do
        send(me, :refused)
        {:refused, :oom}
      else
        next.()
      end
    end

    g = setup_group(drive: :auto, transport: TestTransport, on_exchange: intercept)
    api = NorthTalk.grant!(g.owner, Prompt, binding: self())
    NorthTalk.load!(g, "work", String.replace(@prompt, "hold", "later"), grants: %{"api" => api})
    caller = Task.async(fn -> NorthTalk.request(g, "work", "question") end)
    assert_receive {:task, pid}
    plan = NorthTalk.preflight_reload!(g, [%{name: "prompt", source: ""}]).plan
    prepared = NorthTalk.prepare_reload!(g, plan, "task")
    send(pid, :answer)
    assert_receive :refused
    refute Task.yield(caller, 40)
    NorthTalk.publish!(prepared)
    NorthTalk.publish!(prepared)
    assert_receive {:released, :reload}
    refute_received {:released, :reload}
    assert {:ok, %Result{value: 42}} = Task.await(caller)
  end

  defp invalid_reply(request) do
    {:ok, Jason.encode!(%{ref: request["ref"], err: %{kind: "host error", code: "invalid value", detail: "test"}})}
  end

  for {decision, status} <- [publish: :published, abort: :aborted] do
    test "query recovers a lost #{decision} reply without unlocking a later reservation" do
      intercept = fn _, bytes, next ->
        request = TestWire.decode(bytes)
        reply = next.()
        if request["m"] == "#{unquote(decision)}-reload", do: invalid_reply(request), else: reply
      end

      g = setup_group(drive: :manual, transport: TestTransport, on_exchange: intercept)
      plan = NorthTalk.preflight_reload!(g, [@doors]).plan
      prepared = NorthTalk.prepare_reload!(g, plan, "lost")
      assert {:error, %HostError{code: "invalid value"}} = NorthTalk.unquote(decision)(prepared)
      assert %{status: unquote(status)} = NorthTalk.reload_attempt!(g, "lost")
      NorthTalk.pump!(g, [])
      fresh = NorthTalk.preflight_reload!(g, [@weather]).plan
      NorthTalk.prepare_reload!(g, fresh, "next")
      assert %{status: unquote(status)} = NorthTalk.reload_attempt!(g, "lost")
      assert {:error, %HostError{code: "reload busy"}} = NorthTalk.pump(g)
    end
  end

  test "releasing a plan leaves other reviews and attempt records independent" do
    g = setup_group(drive: :manual)
    first = NorthTalk.preflight_reload!(g, [@doors]).plan
    second = NorthTalk.preflight_reload!(g, [@weather]).plan
    NorthTalk.release_reload_plan!(first)
    assert {:error, _} = NorthTalk.prepare_reload(g, first, "discarded")
    prepared = NorthTalk.prepare_reload!(g, second, "a")
    assert {:error, %HostError{code: "reload busy"}} = NorthTalk.release_reload_plan(second)
    NorthTalk.abort!(prepared)
    assert :ok = NorthTalk.release_reload_attempt(g, "a")
    NorthTalk.prepare_reload!(g, second, "b") |> NorthTalk.abort!()
    assert :ok = NorthTalk.release_reload_plan(second)
    assert %{status: :aborted} = NorthTalk.reload_attempt!(g, "b")
    assert {:error, _} = NorthTalk.prepare_reload(g, second, "discarded")
  end

  test "a permanent task answer refusal fails the call once and frees the Group" do
    me = self()

    intercept = fn _, bytes, next ->
      request = TestWire.decode(bytes)

      if request["m"] == "answer" do
        send(me, :answer_attempt)
        invalid_reply(request)
      else
        next.()
      end
    end

    g = setup_group(drive: :auto, transport: TestTransport, on_exchange: intercept)
    api = NorthTalk.grant!(g.owner, Prompt, binding: self())
    NorthTalk.load!(g, "work", String.replace(@prompt, "hold", "later"), grants: %{"api" => api})
    caller = Task.async(fn -> NorthTalk.request(g, "work", "question") end)
    assert_receive {:task, pid}
    send(pid, :answer)
    assert_receive :answer_attempt
    assert {:error, %NorthTalk.ScriptError{}} = Task.await(caller)
    assert {:ok, %Result{value: 57}} = NorthTalk.request(g, "doors", "readIt")
    refute_received :answer_attempt
  end

  test "older reactors refuse Batch Reload and keep ordinary calls working" do
    g = setup_group(transport: TestTransport, hide: ["batch-reload-v1"])
    assert {:error, %HostError{code: "incompatible core"}} = NorthTalk.preflight_reload(g, [])
    assert {:ok, %Result{value: 57}} = NorthTalk.request(g, "doors", "readIt")
  end
end
