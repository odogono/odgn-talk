ExUnit.start()

# Run the same Host suite with binary callbacks as well.
if System.get_env("NORTH_TALK_CALLBACKS") == "fields" do
  Application.put_env(:north_talk, :binary_callbacks, true)
end
